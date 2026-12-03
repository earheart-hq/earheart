// One take from captured audio to delivered words: speech-to-text, snippets,
// cleanup (with the raw-transcript fallback), aliases, History, delivery and
// usage — or, for a voice command, the transcript handed to the command
// session. A take whose transcription fails is held for retry (failed-take.js).

const { clipboard } = require("electron");
const settings = require("../settings");
const engines = require("../engines");
const route = require("../services/route");
const { deliver } = require("../output/deliver");
const { deliverText } = require("../output/single-line");
const history = require("../history");
const usage = require("../usage");
const recordings = require("../recordings");
const windows = require("../windows");
const logger = require("../util/logger");
const { wavDurationSec } = require("../util/wav");
const { withRetry } = require("../util/retry");
const { vocabularyTerms } = require("../util/join-text");
const { t } = require("../i18n");
const { trayOrMenuBar } = require("../util/tray-place");
const { describeError } = require("../error-text");
const { applyAliases } = require("../../renderer/aliases");
const { usesClipboard } = require("../../renderer/snippets");
const { expandTranscript } = require("../text-expansions");
const { guardCleaned } = require("../formatting-profiles");
const { overlayStatus, sendProgress, retryNotice, hideOverlaySoon } = require("./overlay-bridge");
const { transcribeWithEstimate } = require("./transcribe");
const { cleanupAvailability, cleanupLimits } = require("./cleanup-readiness");
const { withFormatting, DEFAULT_FORMATTING } = require("./take-context");

// How long the failure card stays up when it offers Retry: long enough to
// reach for it, then the tray and `earheart --retry` carry on.
const FAILED_TAKE_CARD_MS = 20000;

/** @typedef {import("./take-context").Formatting} Formatting */

// Apply the user's aliases to `text`. Never throws: a failure is logged and
// the text goes out as it was (golden rule 8).
/**
 * @param {string} text
 * @param {unknown} aliases the dictionary's alias records (applyAliases takes any value)
 * @returns {string}
 */
function withAliases(text, aliases) {
  try {
    return applyAliases(text, aliases);
  } catch (err) {
    logger.warn("dictionary aliases failed; delivering the text without them:", err);
    return text;
  }
}

// The values for a snippet's tags (#334), fixed once per dictation: the
// clipboard is read here, before delivery can replace it, and only when a
// saved snippet asks for it. Never throws; an unreadable clipboard is empty.
/** @param {unknown} snippets the saved snippets (settings) */
async function snippetContext(snippets) {
  let text = "";
  if (usesClipboard(snippets)) {
    try {
      text = (await clipboard?.readText()) ?? "";
    } catch (err) {
      logger.warn("could not read the clipboard for a snippet:", /** @type {Error | undefined} */ (err)?.message);
    }
  }
  return { clipboard: text, now: new Date() };
}

// `session` (session.js), `livePreview`, `takes` (take-context.js),
// `cleanup` (cleanup-readiness.js), `hold` (retry.js: the failed-take hold),
// `notify` (notices.js) and `isModelDownloading(kind, id)`.
/**
 * @param {{
 *   session: ReturnType<typeof import("./session").createSession>,
 *   livePreview: ReturnType<typeof import("../live-preview").createLivePreview>,
 *   takes: ReturnType<typeof import("./take-context").createTakeContexts>,
 *   cleanup: ReturnType<typeof import("./cleanup-readiness").createCleanupReadiness>,
 *   hold: ReturnType<typeof import("./retry").createFailedTakeRetry>,
 *   notify: (notice: { title: string, body?: string }) => void,
 *   isModelDownloading: (kind: string, modelId: string) => boolean,
 * }} deps
 */
function createTakeProcessor({ session, livePreview, takes, cleanup, hold, notify, isModelDownloading }) {
  // The last transcript delivery held back because another app took over the
  // clipboard first (#291): not pasted, not on the clipboard, and with History
  // off, nowhere else. Kept in memory (never on disk) for the tray's "Copy last
  // transcription" — `{ text, at, historyId }`, so a newer History entry wins —
  // until a later delivery lands, History is cleared, or the History entry it
  // was saved as (`historyId`; null with History off) is deleted.
  /** @type {{ text: string, at: string, historyId: string | null } | null} */
  let undelivered = null;

  // With `historyId`, only the held-back transcript saved as that History entry
  // goes (the entry was deleted) — not one with the same words from another
  // dictation, nor one History never saved; without it, any (History cleared).
  /** @param {string | null} [historyId] */
  function clearUndelivered(historyId) {
    if (historyId === undefined || (historyId && undelivered?.historyId === historyId)) undelivered = null;
  }

  // Sibling of transcribeWithEstimate: run cleanup with its streamed progress.
  // The builtin worker reports real token progress (generated vs transcript
  // length, capped below 1 — only the reply says done), so on success this sends
  // the explicit final 1; the remote path never showed a bar, so a completion
  // flash there would be noise. The raw-transcript fallback lives one level up,
  // in cleanWithFallback — that's dictation policy, not progress plumbing.
  /**
   * @param {string} raw
   * @param {IpcServiceConfig} cleanupCfg the take's cleanup settings (withFormatting)
   * @param {AbortSignal} signal
   * @param {() => boolean} stale
   * @returns {Promise<string>}
   */
  async function cleanWithProgress(raw, cleanupCfg, signal, stale) {
    const text = guardCleaned(
      cleanupCfg.formattingStyle,
      raw,
      await route.clean(raw, cleanupCfg, signal, {
        ...cleanupLimits(),
        onProgress: (/** @type {number} */ fraction) => {
          if (!stale()) sendProgress("cleaning", fraction);
        },
      })
    );
    if (cleanupCfg.engine === "builtin" && !stale()) {
      sendProgress("cleaning", 1);
    }
    return text;
  }

  // Cleanup is an enhancement, never a gate (Golden rule 8): when it fails, the
  // raw transcript becomes the text and the user is told why. A failure that can
  // pass (a crashed or wedged worker, a service that blinked — util/retry.js) is
  // retried first, so the fallback is the last resort rather than the first.
  // Never throws, so the words always reach history and delivery. A failure
  // caused by a cancel (or a newer session) says nothing — the dictation is
  // over, and the caller re-checks stale() before using the result. Resolves to
  // { text, cleaned }.
  /**
   * @param {string} raw
   * @param {IpcServiceConfig} cleanupCfg the take's cleanup settings (withFormatting)
   * @param {AbortSignal} signal
   * @param {() => boolean} stale
   * @returns {Promise<{ text: string, cleaned: boolean }>}
   */
  async function cleanWithFallback(raw, cleanupCfg, signal, stale) {
    let attempts = 1;
    try {
      const text = await withRetry(
        (n) => {
          attempts = n;
          return cleanWithProgress(raw, cleanupCfg, signal, stale);
        },
        { stale, signal, onRetry: retryNotice("cleaning", "cleanup") }
      );
      return { text, cleaned: true };
    } catch (err) {
      if (!stale()) {
        logger.error("cleanup failed:", err);
        notify({
          title:
            attempts > 1
              ? t("pipeline.cleanupFailedTimes.title", { count: attempts })
              : t("pipeline.cleanupFailed.title"),
          // The raw message is for the log above; the notice gets keyed text.
          body: describeError(err),
        });
      }
      return { text: raw, cleaned: false };
    }
  }

  /**
   * @param {number} sid the session the take belongs to
   * @param {ArrayBuffer | Buffer} wavArrayBuffer the take's WAV (a retry's is the held Buffer)
   * @param {{ retry?: boolean, purpose?: string, formatting?: Formatting | null }} [opts]
   *   `formatting`: a retried take's frozen formatting decision (take-context.js)
   */
  async function processTake(
    sid,
    wavArrayBuffer,
    { retry = false, purpose = "dictation", formatting: retryFormatting } = {}
  ) {
    // Read-only for the whole take: a frozen snapshot, not a copy (settings.peek).
    const cfg = settings.peek();
    // Snapshot the committed chunk decodes BEFORE cancelling the live preview
    // (cancel resets them): they are the final transcript's prefix, so the
    // final pass only decodes the audio tail. A retry has no live preview of its
    // own (whatever is there belongs to no take), so it decodes the whole take.
    const assembly = cfg.stt.engine === "builtin" && !retry ? livePreview.snapshotFinal() : null;
    // The final pass is authoritative; stop any partial work so it doesn't
    // contend with the real transcribe/clean on the engine workers.
    livePreview.cancel();

    session.dispatch(retry ? "process" : "captured");
    const controller = new AbortController();
    session.abortController = controller;
    const { signal } = controller;
    // Once deliver() returns, the words are on the clipboard or pasted; a later
    // failure (the done card) must not tell the user they were lost.
    let delivered = false;
    // Past transcription, a failure has words to fall back on (raw text when
    // cleanup fails, History when delivery does); before it, only the audio.
    let transcribed = false;
    const stale = () => !session.isCurrent(sid) || signal.aborted;
    // Set first thing in the try: everything after the dispatch above runs
    // inside it, so a throw anywhere still reaches the catch and the finally
    // (the session back to idle). The catch copes with neither being set yet.
    let wav = null;
    let formatting = DEFAULT_FORMATTING;

    try {
      // A view over the captured ArrayBuffer, not a copy. A retry hands back the
      // held take's Buffer, which Buffer.from would copy whole — nothing writes
      // to it, so it is used as it is.
      wav = Buffer.isBuffer(wavArrayBuffer) ? wavArrayBuffer : Buffer.from(wavArrayBuffer);
      // The snippet tags' values (#334) are fixed here, as the take stops: the
      // clipboard is the user's own until delivery replaces it.
      const snippetValues = await snippetContext(cfg.snippets);
      // The take's frozen formatting: a retry reuses the failed take's own.
      formatting = retry ? retryFormatting || DEFAULT_FORMATTING : await takes.formattingFor(sid);
      const cleanupCfg = withFormatting(cfg.cleanup, formatting);

      const builtinCleanup =
        cfg.cleanup.enabled && cfg.cleanup.engine === "builtin" && cleanupAvailability(cfg.cleanup).ok;
      if (builtinCleanup) {
        // Free the cleanup worker NOW: an in-flight live-preview clean would
        // otherwise keep generating and the final clean would queue behind it.
        engines.cancelClean();
        // Prefill-ahead: the committed text is a known prefix of the final
        // transcript, so its prompt prefix can be evaluated on the cleanup worker
        // WHILE the tail decodes on the STT worker. The final clean then only
        // prefills the tail's words before generating. Best effort.
        if (assembly && !assembly.broken && assembly.committedRaw) {
          cleanup.primeLogged(cleanupCfg, sid, assembly.committedRaw);
        }
      }

      overlayStatus("transcribing");
      const { text: raw, partial } = await transcribeWithEstimate(
        wav,
        cfg.stt,
        signal,
        stale,
        assembly,
        vocabularyTerms(cfg.cleanup)
      );
      transcribed = true;
      if (stale()) return;

      // A voice command (#344) ends here: the transcript is the spoken
      // instruction, handed to the command session. It is not cleaned up (the
      // cleanup prompt would treat it as dictation), not aliased, not saved to
      // History, not counted in usage and above all never delivered — the
      // instruction must not reach the app the user is working in.
      if (purpose === "command") {
        if (!raw) {
          overlayStatus("empty");
          hideOverlaySoon(session, sid, 1800);
          session.endCommand(sid, "empty");
          return;
        }
        const handlers = session.commandHandlers;
        session.commandHandlers = null;
        windows.hideOverlay();
        handlers?.onTranscript(sid, raw);
        return;
      }

      if (!raw) {
        overlayStatus("empty");
        hideOverlaySoon(session, sid, 1800);
        return;
      }
      if (partial) {
        // Some of the audio could not be decoded (the STT engine died or failed
        // part-way). What was recovered still goes through cleanup and delivery
        // like any dictation; this says it is not the whole thing.
        logger.warn("transcription incomplete: delivering the recovered text");
        notify({
          title: t("pipeline.interrupted.title"),
          body: t("pipeline.interrupted.body"),
        });
      }

      let text = raw;
      let cleaned = false;
      const cleanupReady = cleanupAvailability(cfg.cleanup);
      const rawReason =
        cfg.cleanup.enabled && !cleanupReady.ok && isModelDownloading("cleanup", cleanupReady.modelId)
          ? "cleanup-downloading"
          : null;
      const cleanupOn = cfg.cleanup.enabled && cleanupReady.ok;
      // Saved snippets (#334): a spoken trigger becomes its saved text, exactly,
      // with or without cleanup. Cleanup and aliases then only see the words
      // around the snippets. Nothing spoken as a trigger = the usual path below.
      const expansion = await expandTranscript(raw, cfg.snippets, {
        context: snippetValues,
        clean: cleanupOn
          ? (words) => {
              overlayStatus("cleaning");
              return cleanWithFallback(words, cleanupCfg, signal, stale);
            }
          : null,
        finish: (words) => withAliases(words, cfg.cleanup.aliases),
        stale,
      });
      if (expansion?.stale || stale()) return;
      if (expansion) {
        ({ text, cleaned } = /** @type {import("../text-expansions").Expanded} */ (expansion));
      } else {
        if (cleanupOn) {
          overlayStatus("cleaning");
          ({ text, cleaned } = await cleanWithFallback(raw, cleanupCfg, signal, stale));
          if (stale()) return;
        }
        // Explicit aliases (#335) run on what is delivered — the cleaned text or
        // the raw fallback — so they hold with cleanup off or failing. `raw`
        // stays as transcribed for History.
        text = withAliases(text, cfg.cleanup.aliases);
      }

      // History first: the final text is the user's as soon as it exists,
      // whatever delivery does next (a cancel mid-keystroke, a paste tool that
      // throws). And history never blocks delivery — a failure here is logged
      // and the words still go out.
      let historyId = null;
      if (cfg.history.enabled) {
        try {
          historyId =
            history.add({ raw, text, cleaned, ...(partial ? { incomplete: true } : {}) }, cfg.history) ?? null;
          windows.sendToSettings("history:changed");
          // Opted in (#343): keep the recording as this entry's audio — a turn
          // later, so the encrypted write never delays the paste below.
          recordings.keepLater(historyId, wav, cfg, () => windows.sendToSettings("history:changed", { updated: true }));
        } catch (err) {
          logger.error("history add failed:", err);
        }
      }

      session.dispatch("deliver");
      overlayStatus("delivering");
      // One line for a terminal agent, if the user asked (#68). History above
      // already holds the transcript as it was.
      const outgoing = deliverText(text, cfg.output);
      const result = await deliver(outgoing, cfg.output, signal, { targetApp: retry ? null : takes.targetAppFor(sid) });
      delivered = true;
      // New words have landed: a failed take held from before is superseded.
      // Not sooner — a mis-press, a mic check, a take that hears nothing, fails,
      // is cut short by a dying engine, or is cancelled before delivery must not
      // cost the recording (a retry already took it out).
      if (!retry && !partial && result.method !== "cancelled") hold.failedTake.discard();
      // A cancelled delivery landed nothing, so it supersedes nothing either.
      // Saved to History but deleted (or cleared) while the paste ran: the user
      // removed these words on purpose, so nothing holds them back either.
      const deletedMeanwhile =
        historyId !== null && !history.list().some((/** @type {IpcHistoryEntry} */ entry) => entry.id === historyId);
      if (result.method === "clipboard-changed") {
        undelivered = deletedMeanwhile ? null : { text, at: new Date().toISOString(), historyId };
      } else if (result.method !== "cancelled") undelivered = null;
      // Usage stats (#347): one count per take whose words landed, made after
      // delivery so it costs the paste nothing, and before the stale check
      // because a dismissed overlay doesn't undo a paste. Counts only, never
      // text; a failure here is logged and nothing else changes.
      if (result.method !== "cancelled" && result.method !== "clipboard-changed") {
        try {
          usage.record({ takeId: sid, words: usage.countWords(text), speechMs: wavDurationSec(wav) * 1000 }, cfg.usage);
        } catch (err) {
          logger.warn("usage record failed:", /** @type {Error | undefined} */ (err)?.message);
        }
      }
      if (stale()) return;

      if (result.method === "clipboard-changed") {
        // Nothing was pasted or copied: the newer clipboard is the user's.
        notify({ title: t("pipeline.clipboardChanged.title"), body: result.hint });
      } else if (result.hint) {
        // The overlay's detail row clips after a couple of dozen characters and
        // hides itself seconds later; the full instruction needs somewhere to
        // stay, same as a cleanup failure does.
        notify({
          title: t("pipeline.pasteFailed.title"),
          body: result.hint,
        });
      }
      overlayStatus("done", {
        preview: outgoing.length > 120 ? `${outgoing.slice(0, 120)}…` : outgoing,
        method: result.method,
        note: result.note,
        info: result.info,
        // Same state the history entry records: the card outlives the
        // notification, so it must say the transcript is not the whole take.
        incomplete: partial,
        rawReason,
      });
      hideOverlaySoon(session, sid, result.note || result.info ? 4000 : 1600);
    } catch (err) {
      if (stale()) return;
      logger.error("pipeline failed:", err);
      if (purpose === "command") {
        // No failed-take hold: a retry would run the take as a dictation and
        // type the instruction into the user's app. The command session keeps
        // the card and offers "Speak again" instead.
        const message = describeError(err);
        overlayStatus("error", { message });
        hideOverlaySoon(session, sid, 5000);
        session.endCommand(sid, "error", message);
        return;
      }
      if (delivered) {
        hideOverlaySoon(session, sid, 1600);
        return;
      }
      // Nothing reached the target app. A deliver() failure leaves the words in
      // History (written above, before delivery). A transcription failure has
      // only the audio, so the take is held for a retry instead of lost (#293).
      // Either way the overlay line goes, so the notice has to say it.
      // Only one take is held. When one already is (the service is still down
      // and the user tried again), keep the longer: a quick "testing?" must not
      // replace the five minutes it was testing for.
      // No audio (it failed before the take's buffer existed): nothing to hold.
      const holdable = !transcribed && !!wav;
      const held = holdable ? hold.failedTake.info() : null;
      // `held` and `keep` are only reached when holdable, so `wav` is set.
      const earlier = !!held && held.bytes > /** @type {Buffer} */ (wav).length;
      const kept = !holdable ? null : earlier ? held : hold.failedTake.keep(/** @type {Buffer} */ (wav));
      if (kept && !earlier) hold.setFormatting(formatting);
      overlayStatus("error", {
        message: describeError(err),
        ...(kept ? { failedTake: { expiresInSec: kept.expiresInSec, ...(earlier ? { earlier: true } : {}) } } : {}),
      });
      if (kept) {
        // Never "0 minutes", never more time than is left.
        const minutes = Math.floor(kept.expiresInSec / 60);
        const remaining = minutes < 1 ? t("pipeline.lessThanMinute") : t("pipeline.minutes", { count: minutes });
        notify({
          title: earlier ? t("pipeline.failedEarlierKept.title") : t("pipeline.failedKept.title"),
          body: t(trayOrMenuBar({ tray: "pipeline.failedKept.body", menuBar: "pipeline.failedKept.bodyMac" }), {
            remaining,
            reason: describeError(err),
          }),
        });
      } else {
        notify({ title: t("pipeline.failedNothing.title"), body: describeError(err) });
      }
      hideOverlaySoon(session, sid, kept ? FAILED_TAKE_CARD_MS : 5000);
    } finally {
      if (session.abortController === controller) {
        session.abortController = null;
      }
      if (session.isCurrent(sid)) session.dispatch("finish");
    }
  }

  return { processTake, getUndelivered: () => undelivered, clearUndelivered };
}

module.exports = { createTakeProcessor, withAliases, snippetContext, FAILED_TAKE_CARD_MS };
