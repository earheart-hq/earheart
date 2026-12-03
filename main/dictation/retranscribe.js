// Retranscribing a kept recording (#343): History's Retranscribe runs a saved
// recording through STT and cleanup again with the settings as they are now.
// Never delivers, never shows the overlay, never counts usage.

const settings = require("../settings");
const engines = require("../engines");
const route = require("../services/route");
const history = require("../history");
const recordings = require("../recordings");
const windows = require("../windows");
const logger = require("../util/logger");
const { withRetry } = require("../util/retry");
const { cancelledError } = require("../util/cancelled");
const { transcribeChunked } = require("../chunked-decode");
const { vocabularyTerms } = require("../util/join-text");
const { expandTranscript } = require("../text-expansions");
const { transcribeRemoteTake } = require("./transcribe");
const { cleanupAvailability, cleanupLimits } = require("./cleanup-readiness");
const { withAliases, snippetContext } = require("./process-take");

// STT for a History retranscription: the configured engine, whole take, no
// overlay — this isn't a dictation, so it shows no card and no progress bar.
/**
 * @param {Buffer} wav
 * @param {IpcServiceConfig} sttCfg the STT settings
 * @param {AbortSignal} signal
 * @param {string[]} [terms]
 * @returns {Promise<{ text: string, partial: boolean }>}
 */
async function transcribeKept(wav, sttCfg, signal, terms = []) {
  const stale = () => signal.aborted;
  if (sttCfg.engine !== "builtin") {
    const result = await transcribeRemoteTake(wav, sttCfg, signal, stale);
    if (result.stale) throw cancelledError("cancelled");
    return { text: result.text, partial: false };
  }
  await withRetry(() => engines.ensureStt(sttCfg.builtin.model), { stale, signal });
  const result = await transcribeChunked(wav, {
    runTranscribe: (piece, opts) => route.transcribe(piece, sttCfg, signal, opts),
    restartStt: engines.restartStt,
    stale,
    terms,
    wholeTake: true,
    log: logger,
  });
  if (result.stale) throw cancelledError("cancelled");
  return { text: result.text, partial: result.partial };
}

// Cleanup for a retranscription: like a dictation's (the raw transcript when
// cleanup is off, unavailable or fails, then the explicit aliases on whichever
// text results), but quiet — the result is shown in History, not announced.
/**
 * @param {string} raw
 * @param {IpcSettings} settingsCfg the settings
 * @param {AbortSignal} signal
 * @returns {Promise<{ text: string, cleaned: boolean }>}
 */
async function cleanKept(raw, settingsCfg, signal) {
  const cleanupCfg = settingsCfg.cleanup;
  const ready = cleanupCfg.enabled && cleanupAvailability(cleanupCfg).ok;
  const finish = (/** @type {string} */ words) => withAliases(words, cleanupCfg.aliases);
  // One piece of text through cleanup: { text, cleaned }, the text itself when
  // cleanup is off, unavailable or fails.
  const cleanOne = async (/** @type {string} */ words) => {
    if (!ready) return { text: words, cleaned: false };
    try {
      const text = await withRetry(() => route.clean(words, cleanupCfg, signal, cleanupLimits()), {
        stale: () => signal.aborted,
        signal,
      });
      return { text, cleaned: true };
    } catch (err) {
      if (signal.aborted) throw err;
      logger.warn("retranscription cleanup failed, kept the raw transcript:", /** @type {Error} */ (err).message);
      return { text: words, cleaned: false };
    }
  };
  // Saved snippets (#334) expand exactly as in a dictation (the same helper).
  const expansion = await expandTranscript(raw, settingsCfg.snippets, {
    context: await snippetContext(settingsCfg.snippets),
    clean: ready ? cleanOne : null,
    finish,
    stale: () => signal.aborted,
  });
  if (expansion?.stale) throw cancelledError("cancelled");
  if (expansion) return /** @type {import("../text-expansions").Expanded} */ (expansion);
  const { text, cleaned } = await cleanOne(raw);
  return { text: finish(text), cleaned };
}

// `isIdle()`: no dictation is live (the dictation wins the engines).
// `onSettled()`: a run finished and the engines just ran.
/** @param {{ isIdle: () => boolean, onSettled: () => void }} deps */
function createRetranscription({ isIdle, onSettled }) {
  const retranscriber = recordings.createRetranscriber({
    read: (id) => recordings.getStore().read(id),
    transcribe: (wav, signal) => {
      const cfg = settings.get();
      return transcribeKept(wav, cfg.stt, signal, vocabularyTerms(cfg.cleanup));
    },
    clean: (raw, signal) => cleanKept(raw, settings.get(), signal),
    setRetry: (id, retry) => history.setRetry(id, retry),
    canStart: () => isIdle(),
    onSettled: () => onSettled(),
  });

  /**
   * Transcribe History entry `id`'s kept recording again with the settings as
   * they are now. Never delivers. Resolves to { ok: true, stored, retry } or
   * { ok: false, error } — "busy", "dictating", "missing", "unreadable",
   * "insecure" or a file-system code.
   * @param {string} id
   */
  async function retranscribe(id) {
    const result = await retranscriber.run(id);
    // An update to an existing entry: Settings stays on the page showing it.
    if (result.ok || result.retry) windows.sendToSettings("history:changed", { updated: true });
    return result;
  }

  // A dictation starting stops a running retranscription, marked cancelled.
  return { retranscribe, cancel: () => retranscriber.cancel() };
}

module.exports = { createRetranscription };
