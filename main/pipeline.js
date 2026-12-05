// The dictation pipeline: record -> transcribe -> clean up -> deliver.
//
// This is the facade the rest of the app uses (main.js, the tray, hotkeys,
// Commands, the updater): it composes the pieces under dictation/ and owns
// the recording controls — start, stop, pause, discard, cancel. The pieces:
//
//   dictation/state.js             the states and the one table of moves
//   dictation/session.js           session id, current state, listeners
//   dictation/take-context.js      each take's frozen destination formatting
//   dictation/overlay-bridge.js    messages to the overlay, readiness waits
//   dictation/transcribe.js        speech-to-text with its progress estimate
//   dictation/process-take.js      STT → snippets → cleanup → History → deliver
//   dictation/retry.js             the failed take held for retry
//   dictation/retranscribe.js      History's Retranscribe of kept recordings
//   dictation/cleanup-readiness.js cleanup downloads, notices and warm-ups
//   dictation/idle-eviction.js     unloading idle models
//   dictation/ipc.js               the overlay's IPC answers
//
// The rest of the app sees the coarse phase:
//   idle ──hotkey──▶ recording ──hotkey──▶ processing ──▶ idle
//                        │                     │
//                        └──cancel──▶ idle ◀───┘ (error/cancel)
//
// Recording happens in the overlay renderer (it owns the microphone); the
// captured WAV arrives here over IPC and the rest runs in the main process.

const windows = require("./windows");
const settings = require("./settings");
const route = require("./services/route");
const engines = require("./engines");
const logger = require("./util/logger");
const { describeError } = require("./error-text");
const { t } = require("./i18n");
const { createLivePreview } = require("./live-preview");
const { guardCleaned } = require("./formatting-profiles");
const { sttNotReadyNotice, sttDownloadingNotice } = require("./setup-notices");
const { createSession } = require("./dictation/session");
const { createTakeContexts, withFormatting } = require("./dictation/take-context");
const { overlayStatus, whenOverlayReady, hideOverlaySoon, recordStartPayload } = require("./dictation/overlay-bridge");
const { transcribeLive } = require("./dictation/transcribe");
const { createTakeProcessor } = require("./dictation/process-take");
const { createFailedTakeRetry } = require("./dictation/retry");
const { createRetranscription } = require("./dictation/retranscribe");
const { createCleanupReadiness, cleanupAvailability, cleanupLimits } = require("./dictation/cleanup-readiness");
const { createIdleEviction } = require("./dictation/idle-eviction");
const { registerPipelineIpc } = require("./dictation/ipc");
const { createNotices } = require("./dictation/notices");

/** @import { Formatting, TakeContext } from "./dictation/take-context" */

const isIdle = () => session.phase() === "idle";

const idleEviction = createIdleEviction({ isIdle });
const session = createSession({
  logger,
  // The watchdog follows the fine-grained state: any way out of "stopping".
  onTransition: (prev, next) => {
    if (prev === "stopping" && next !== "stopping") clearStopWatchdog();
  },
  // Models should stay resident while a dictation is active; only count idle
  // time once we're back to idle. Re-arming on each return to idle resets the
  // window after every dictation.
  onPhase: (phase) => {
    if (phase === "idle") {
      idleEviction.arm();
      cleanup.reconcile();
    } else {
      idleEviction.cancel();
    }
  },
});
const notices = createNotices();
const takes = createTakeContexts({ session });
const cleanup = createCleanupReadiness({ session, isIdle });

// Known missing optional files bypass cleanup; this says which are on their
// way (set by init).
// modelId is undefined for a model the settings name none of (see process-take.js).
/** @type {(kind: string, modelId: string | undefined) => boolean} */
let isModelDownloading = () => false;

// Live preview (the streaming partial transcript shown while recording) lives in
// its own module; the pipeline just feeds it audio and cancels it at the right
// lifecycle points. Dependencies are injected so it stays free of our private
// session/state — `isCurrent(sid)` is the single source of truth for "this sid
// is still the active recording".
const livePreview = createLivePreview({
  runTranscribe: transcribeLive,
  runCleanup: async (raw, cleanupCfg, signal) => {
    const formatting = await takes.formattingFor(session.sid);
    const text = await route.clean(raw, withFormatting(cleanupCfg, formatting), signal, cleanupLimits());
    return guardCleaned(formatting.styleId, raw, text);
  },
  canCleanup: (cfg) => cleanupAvailability(cfg).ok,
  sendToOverlay: windows.sendToOverlay,
  getSettings: settings.peek,
  isCurrent: (sid) => session.isCurrent(sid) && session.phase() === "recording",
  // Partials are best-effort and must never disturb the dictation, but silently
  // swallowing their errors hid real breakage (STT model still loading or not
  // downloaded) — so surface them here for diagnosis without interrupting.
  onError: (err) => logger.warn("live preview partial failed:", /** @type {Error} */ (err).message),
  onCleanupError: (err) => logger.warn("live preview cleanup failed; retrying with backoff:", err),
});

const retranscription = createRetranscription({
  isIdle,
  // The engines just ran: restart their idle window from now.
  onSettled: () => {
    if (isIdle()) idleEviction.arm();
  },
});

let dismissPalette = () => false;
/** @param {() => boolean} guard */
function setPaletteGuard(guard) {
  dismissPalette = guard;
}
// Truly idle: not even a retry waiting on the overlay.
function isPaletteIdle() {
  return session.state === "idle";
}
function paletteBlocksDictation() {
  if (!dismissPalette()) return false;
  notices.commands.show({ title: t("pipeline.paletteClosed.title"), body: t("pipeline.paletteClosed.body") });
  return true;
}

// Both callers (the overlay's audio:captured, a retry) fire and forget. The
// take handles its own failures; anything that escapes them (a throw before
// its try, or inside its catch) is logged here rather than left unhandled.
// A throw before the try also skips the finally that returns the session to
// idle, so a take still current and not yet over is ended here, as an
// overlay error would end it: left alone, it would ignore every later press.
/**
 * @param {number} sid
 * @param {IpcAudio} wav the overlay's capture, or a retry's held Buffer
 * @param {{ retry?: boolean, purpose?: string, formatting?: Formatting | null }} [opts]
 */
function runTake(sid, wav, opts) {
  return processor.processTake(sid, wav, opts).catch((err) => {
    logger.error("take failed outside its error handling:", err);
    if (!session.isCurrent(sid) || session.state === "idle") return;
    try {
      const message = describeError(err);
      session.endCommand(sid, "error", message);
      session.abortController?.abort();
      session.abortController = null;
      livePreview.cancel();
      session.dispatch("cancel");
      overlayStatus("error", { message });
      hideOverlaySoon(session, sid, 5000);
    } catch (endErr) {
      // Still fire and forget: never an unhandled rejection.
      logger.error("ending the failed take failed:", endErr);
    }
  });
}

const failedTakes = createFailedTakeRetry({
  session,
  blocked: paletteBlocksDictation,
  beforeRun: () => retranscription.cancel(),
  runTake,
});

const processor = createTakeProcessor({
  session,
  livePreview,
  takes,
  cleanup,
  hold: failedTakes,
  notify: notices.notify,
  isModelDownloading: (kind, modelId) => isModelDownloading(kind, modelId),
});

function toggle() {
  if (session.phase() === "idle") {
    startRecording();
  } else if (session.phase() === "recording") {
    stopRecording();
  }
  // While processing, the hotkey is ignored; cancel is available on the
  // overlay and in the tray menu.
}

// Pause/resume the dictation in progress (pause hotkey / `earheart --pause`).
// Only meaningful while recording; the overlay owns the actual pause state
// and additionally no-ops while the mic is still warming, so a stray press
// anywhere else does nothing.
function pauseToggle() {
  if (session.phase() === "recording") windows.sendToOverlay("record:pause-toggle");
}

// Discard hotkey / `earheart --discard`: press the overlay's ✕ key. The
// overlay already knows what ✕ means in each phase (discard the take while
// recording, cancel while processing, only dismiss once the paste is in
// flight), so the keyboard route runs that same handler instead of a second
// copy of those rules here. Idle, it releases a failed take held for retry.
// (The discard hotkey itself is only registered while a dictation is live, so
// idle this is `earheart --discard` — a held take doesn't grab a global key.)
function discard() {
  if (session.phase() !== "idle") windows.sendToOverlay("record:discard");
  else failedTakes.discard();
}

// `command` (a voice command's { onTranscript, onEnd }) makes this take a
// command take; without it the take is an ordinary dictation. Returns the
// session id, or false when nothing started.
/** @param {import("./commands/session").CommandHandlers | null} [command] */
function startRecording(command = null) {
  // Selection capture is asynchronous: a dictation may have started since
  // the command checked availability. Never replace a live take here (a retry
  // still waiting on the overlay is superseded, as it always was).
  if (!session.can("start")) return false;
  if (paletteBlocksDictation()) return false;
  const cfg = settings.peek();
  // A built-in model that isn't on disk can't transcribe this dictation: say
  // so now, before the microphone opens, instead of after the user has spoken
  // (the final pass would throw "not downloaded" and the take would be lost).
  // Asked on every press, so finishing the download or switching engines works
  // at once. Nothing has started yet, so there is nothing to undo.
  const readiness = engines.getSttReadiness(cfg.stt);
  if (!readiness.ok) {
    logger.warn(`not recording: speech model ${readiness.modelId} is ${readiness.reason}`);
    // Started at launch (or in Settings) and still on its way: say so, rather
    // than asking the user to download what is already downloading.
    const downloading = readiness.reason === "missing" && isModelDownloading("stt", readiness.modelId);
    notices.setup.show(downloading ? sttDownloadingNotice(readiness) : sttNotReadyNotice(readiness), {
      critical: true,
    });
    return false;
  }
  // The dictation wins the engines: a History retranscription still running
  // (#343) stops and is marked cancelled, to be tried again later.
  retranscription.cancel();
  const sid = session.next();
  session.purpose = command ? "command" : "dictation";
  session.commandHandlers = command;
  session.dispatch("start");
  // takes.begin sets `promise` on every path (take-context.js), so it is never null here.
  const take = /** @type {TakeContext & { promise: Promise<Formatting> }} */ (takes.begin(sid, cfg.formatting));
  // Warm the built-in models as recording begins, so their load time is hidden
  // under the time the user spends speaking instead of being paid after stop.
  // STT: with live preview on this also keeps the first partials from all being
  // dropped while the model loads (the drop-if-busy guard discards every tick
  // until a decode is free). Cleanup: loading the LLM takes seconds cold and used
  // to start only after transcription finished; priming additionally prefills
  // the static prompt prefix so even the first clean of the session skips it.
  // Both are best effort — the final pass loads them again (ensureStt, and the
  // cleanup worker's own load before each clean; both idempotent) and surfaces
  // real errors there; a failed warm-up here must never block the recording.
  if (cfg.stt.engine === "builtin") {
    engines.ensureStt(cfg.stt.builtin.model).catch(() => {});
  }
  cleanup.cancelBackgroundPrime();
  const cleanupReady = cleanupAvailability(cfg.cleanup);
  if (cleanupReady.reason === "missing" && !isModelDownloading("cleanup", cleanupReady.modelId))
    cleanup.missingNotice(cleanupReady);
  if (cfg.cleanup.enabled && cfg.cleanup.engine === "builtin" && cleanupReady.ok) {
    // Waits for the destination (bounded), not for the recording: the prompt
    // prefix includes the take's formatting block.
    /** @param {Formatting} formatting */
    const prime = (formatting) => {
      if (session.isCurrent(sid) && session.phase() === "recording")
        cleanup.primeLogged(withFormatting(cfg.cleanup, formatting), sid);
    };
    if (take.frozen) prime(take.frozen);
    // A failed formatting lookup is logged where it happens (take-context.js).
    else take.promise.then(prime, () => {}).catch((err) => logger.warn("cleanup warm-up failed:", err));
  }
  const win = windows.createOverlay();
  const starting = () => session.isCurrent(sid) && session.state === "starting";
  const begin = () => {
    if (!starting()) return; // cancelled before the overlay was ready
    session.dispatch("overlayReady");
    windows.showOverlay();
    windows.sendToOverlay("record:start", recordStartPayload(cfg, sid));
  };
  // The overlay may still be loading right after launch (or after a renderer
  // crash); sending into a loading page would silently drop the message. A
  // load that fails would leave the take "recording" with no overlay to stop
  // it, so it ends here instead.
  whenOverlayReady(win, begin, () => {
    if (!starting()) return;
    logger.error("overlay failed to load; the recording did not start");
    session.endCommand(sid, "error", "The recording window failed to load");
    session.next();
    livePreview.cancel();
    session.dispatch("overlayFailed");
    notices.notify({ title: t("pipeline.overlayFailed.title"), body: t("pipeline.overlayFailed.body") });
  });
  return sid;
}

// Enter-to-stop (#338): stop the take once per session, even if the grab fires
// twice (autorepeat, a second press before the state change lands). The
// session id changes on every new take and on cancel, so the guard resets.
let enterStopSid = 0;
function stopFromEnter() {
  if (session.phase() !== "recording" || enterStopSid === session.sid) return false;
  enterStopSid = session.sid;
  stopRecording();
  return true;
}

// How long the overlay has to answer record:stop. Its answer is the encoded
// take, ready in well under a second even for a long one; a stop that lands
// while the mic is still starting waits for it to go live first. Past this,
// the renderer is taken to be hung (busy, or stalled in getUserMedia) and the
// take is abandoned rather than holding the hotkeys and ducking forever.
const STOP_WATCHDOG_MS = 15000;
/** @type {ReturnType<typeof setTimeout> | null} */
let stopWatchdog = null;

function clearStopWatchdog() {
  if (stopWatchdog) clearTimeout(stopWatchdog);
  stopWatchdog = null;
}

function stopRecording() {
  // Stopped before the overlay could even start: nothing was recorded, and a
  // record:stop sent into the loading page would be lost (the recording would
  // then start after the user stopped it). There is nothing to keep.
  if (session.state === "starting") {
    cancel();
    return;
  }
  // The overlay answers with `audio:captured` — or `record:cancelled` when
  // the mic never went live (nothing captured, nothing to transcribe), or
  // `record:error`. Any of them leaves "stopping", which disarms the
  // watchdog; a second press keeps the first press's deadline.
  windows.sendToOverlay("record:stop");
  const first = session.state === "recording";
  if (!session.can("stop")) return;
  session.dispatch("stop");
  if (!first) return;
  const sid = session.sid;
  stopWatchdog = setTimeout(() => {
    stopWatchdog = null;
    if (!session.isCurrent(sid) || session.state !== "stopping") return;
    logger.error(`overlay never answered record:stop within ${STOP_WATCHDOG_MS} ms; abandoning the take`);
    const message = t("pipeline.stopLost.body");
    session.endCommand(sid, "error", message);
    const next = session.next(); // a late answer from the hung renderer is stale
    livePreview.cancel();
    // Let go of the mic, should the renderer come back.
    windows.sendToOverlay("record:cancel");
    session.dispatch("stopTimeout");
    overlayStatus("error", { message });
    hideOverlaySoon(session, next, 5000);
    // A hung overlay may never paint its card.
    notices.notify({ title: t("pipeline.stopLost.title"), body: message });
  }, STOP_WATCHDOG_MS);
  stopWatchdog.unref?.();
}

function onOverlayRendererGone() {
  if (!session.can("rendererGone")) return;
  const message = t("pipeline.overlayGone");
  session.endCommand(session.sid, "error", message);
  session.next(); // invalidate any capture event from the dead renderer
  livePreview.cancel();
  session.dispatch("rendererGone");
  overlayStatus("error", { message });
}

function cancel() {
  session.endCommand(session.sid, "cancelled");
  session.next(); // invalidate in-flight session events
  livePreview.cancel();
  if (session.phase() === "recording") {
    windows.sendToOverlay("record:cancel");
  } else if (session.phase() === "processing" && session.abortController) {
    session.abortController.abort();
    // The abort only mutes the reply; the cleanup worker would keep generating
    // for nothing (and delay the next dictation's clean). Stop it too.
    engines.cancelClean();
  }
  session.dispatch("cancel");
  windows.hideOverlay();
}

/** @param {{ isDownloading?: (kind: string, modelId: string | undefined) => boolean }} [deps] */
function init({ isDownloading = () => false } = {}) {
  isModelDownloading = isDownloading;
  registerPipelineIpc({
    session,
    livePreview,
    takes,
    processTake: runTake,
    retry: failedTakes,
    cancel,
  });
}

// Re-arm the idle-unload timer with the latest setting (e.g. the user changed
// the idle window in Settings). Only matters while idle; an active dictation
// re-arms from the new value when it finishes.
function onSettingsChanged() {
  cleanup.reconcile();
  if (!isIdle()) return;
  idleEviction.rearm();
}

module.exports = {
  init,
  setPaletteGuard,
  isPaletteIdle,
  toggle,
  pauseToggle,
  stopFromEnter,
  discard,
  startCommandRecording: startRecording,
  stopRecording,
  retryFailedTake: () => failedTakes.retry(),
  /** @param {string} id a History entry's */
  retranscribe: (id) => retranscription.retranscribe(id),
  discardFailedTake: () => failedTakes.discard(),
  getFailedTake: () => failedTakes.info(),
  /** @param {Parameters<typeof failedTakes.onChange>[0]} listener */
  onFailedTakeChange: (listener) => failedTakes.onChange(listener),
  cancel,
  onOverlayRendererGone,
  // The public phase: "idle", "recording" or "processing".
  getState: () => session.phase(),
  // When idle eviction unloads the built-in models (ms since the epoch), or
  // null when nothing is armed (main/status-file.js).
  unloadAt: () => idleEviction.unloadAt(),
  getUndelivered: () => processor.getUndelivered(),
  /** @param {string | null} [historyId] */
  clearUndelivered: (historyId) => processor.clearUndelivered(historyId),
  /** @param {(phase: string) => void} listener */
  onStateChange: (listener) => session.onStateChange(listener),
  /** @param {(live: boolean) => void} listener */
  onCaptureChange: (listener) => session.onCaptureChange(listener),
  onSettingsChanged,
  /** @param {string} id the cleanup model's */
  onCleanupDownloaded: (id) => cleanup.onDownloaded(id),
};
