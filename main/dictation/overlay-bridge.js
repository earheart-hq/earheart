// What the dictation says to the overlay, and when the overlay can hear it.
// Recording happens in the overlay renderer (it owns the microphone); these
// are the main-side messages and the readiness wait in one place.
//
// `windows.sendToOverlay` is looked up at call time, never destructured:
// scripts/e2e-latency.js wraps it after require to timestamp status sends.

const windows = require("../windows");
const logger = require("../util/logger");
const { prettyHotkey } = require("../util/hotkey-label");

function overlayStatus(status, detail) {
  windows.sendToOverlay("pipeline:status", { status, detail });
}

// A stage about to try again: log why, and say so on the overlay, whose phase
// title stays and whose detail line counts the tries — a bar starting over
// with no explanation would read as a hang. Re-sending the status also
// retires the failed attempt's progress bar.
function retryNotice(phase, what) {
  return ({ attempt, of, err }) => {
    logger.warn(`${what} failed, retrying (attempt ${attempt} of ${of}):`, err?.message);
    overlayStatus(phase, { retry: { attempt, of } });
  };
}

// Determinate progress within a processing phase. A separate event from
// pipeline:status: status means "the phase changed" (and resets the overlay's
// transcript/layout), progress just advances the bar for the current phase.
// The 0..1 field is named `fraction` to match the models:progress vocabulary.
function sendProgress(phase, fraction) {
  windows.sendToOverlay("pipeline:progress", { phase, fraction });
}

// Run `onReady` once the overlay page has loaded, or `onFail` if that load
// fails. Exactly one runs, and it lets go of every listener: one left behind
// would fire on the overlay's NEXT load — a renderer-crash reload, minutes
// later.
//
// did-finish-load fires while isLoading() still reports true, and
// did-stop-loading ends that same loading state right after (as openSettings
// in main/windows.js knows). Asked in between, the finish is already past, so
// a did-stop-loading with no fail before it also means ready. It is also all a
// renderer that dies mid-load reports; render-process-gone follows at once
// and ends the take in the pipeline.
function whenOverlayReady(win, onReady, onFail) {
  const contents = win.webContents;
  if (!contents.isLoading()) {
    onReady();
    return;
  }
  let settled = false;
  const settle = (run) => () => {
    contents.removeListener("did-finish-load", loaded);
    contents.removeListener("did-fail-load", failed);
    contents.removeListener("did-stop-loading", loaded);
    if (settled) return;
    settled = true;
    run();
  };
  const loaded = settle(onReady);
  const failed = settle(onFail);
  contents.once("did-finish-load", loaded);
  contents.once("did-fail-load", failed);
  contents.once("did-stop-loading", loaded);
}

// Hide the card after `ms`, unless a new session started in the meantime.
// Unref'd: a pending hide is no reason to keep the process alive (the app
// does that anyway; under plain Node it held each test file open for up to
// 20 s after its last test).
function hideOverlaySoon(session, sid, ms) {
  setTimeout(() => {
    if (session.isCurrent(sid) && session.phase() === "idle") windows.hideOverlay();
  }, ms).unref();
}

// The record:start payload for take `sid`, from the settings as it starts.
function recordStartPayload(cfg, sid) {
  const liveOn = cfg.stt.engine === "builtin" && cfg.stt.livePreview?.enabled;
  return {
    sid,
    deviceId: cfg.audio.deviceId,
    // Automatic selection (#339): resolved in the overlay, which can see
    // the devices; "manual" is the saved deviceId above, as ever.
    mic: {
      mode: cfg.audio.micMode,
      includeBluetooth: cfg.audio.micIncludeBluetooth,
      includeVirtual: cfg.audio.micIncludeVirtual,
    },
    maxSeconds: cfg.audio.maxRecordingSeconds,
    // Start/stop/error cues (#341), read per take like the cap; null = off.
    sounds: cfg.audio.recordSounds ? { volume: cfg.audio.recordSoundVolumePercent / 100 } : null,
    // Named in the ✕ key's tooltip, so the keyboard route is discoverable.
    discardHotkey: prettyHotkey(cfg.discardHotkey),
    // Chunked partial decoding runs whenever STT is builtin (the committed
    // chunk decodes become the final transcript's prefix — see
    // live-preview.js); `display` additionally paints the live transcript
    // and is the user's toggle. Remote STT gets neither (the HTTP path
    // would be hammered with repeated uploads).
    livePreview:
      cfg.stt.engine === "builtin" ? { ...cfg.stt.livePreview, enabled: true, display: !!liveOn } : { enabled: false },
  };
}

module.exports = { overlayStatus, retryNotice, sendProgress, whenOverlayReady, hideOverlaySoon, recordStartPayload };
