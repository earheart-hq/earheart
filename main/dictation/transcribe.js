// Speech-to-text for a take: the final pass with its estimated progress bar,
// the live preview's chunk decodes, and remote STT in retried pieces.

const path = require("node:path");
const { app } = require("electron");
const route = require("../services/route");
const engines = require("../engines");
const logger = require("../util/logger");
const { createPersistedRtfEstimator } = require("../util/rtf");
const { wavDurationSec, wavSliceFromFrame } = require("../util/wav");
const { transcribeChunked, transcribeRemote, MAX_DECODE_SECONDS } = require("../chunked-decode");
const { withRetry } = require("../util/retry");
const { cancelledError } = require("../util/cancelled");
const { sendProgress, retryNotice } = require("./overlay-bridge");

// The final STT decode exposes no progress, so the transcribing bar runs on an
// estimate calibrated by the measured realtime factor of previous decodes,
// persisted in userData so calibration survives app restarts. The singleton is
// created lazily because app.getPath needs the app ready; the first use is
// inside processTake(). (Same deferred-getPath shape as history.js/settings.js.)
/** @type {ReturnType<typeof createPersistedRtfEstimator> | null} */
let sttRtf = null;

// Cadence of the estimated transcribing bar. Faster than the worker's own
// 100ms progress throttle so the two bars feel equally alive, well below the
// bar's 150ms CSS width transition so motion stays continuous.
const STT_PROGRESS_TICK_MS = 120;

function getSttRtf() {
  if (!sttRtf) {
    sttRtf = createPersistedRtfEstimator(path.join(app.getPath("userData"), "stt-rtf.json"));
  }
  return sttRtf;
}

// What the final pass decodes, and what it falls back to, given the live
// preview's snapshot (null for remote STT). A trusted snapshot leaves only the
// tail past its committed text (`prefixText`, which precedes `decodeWav`
// exactly); otherwise the whole recording is decoded, and a broken snapshot's
// words — which have holes — are only salvage for ranges that fail. A take
// within MAX_DECODE_SECONDS is always decoded whole (transcribeChunked's
// wholeTake), with a trusted snapshot's chunks as salvage too: decoded in one
// go it keeps more of the words than a committed chunk plus its tail ("Short
// takes: one decode or pieces" in docs/long-recordings.md).
/**
 * @typedef {ReturnType<ReturnType<typeof import("../live-preview").createLivePreview>["snapshotFinal"]>} Assembly
 *   the live preview's committed chunk decodes (live-preview.js snapshotFinal)
 */

/**
 * @param {Buffer} wav
 * @param {Assembly | null} assembly
 */
function decodePlan(wav, assembly) {
  const plan = { decodeWav: wav, tailOnly: false, prefixText: "", salvageText: "", salvageChunks: [] };
  if (!assembly) return plan;
  if (!assembly.broken && assembly.decodedSamples > 0 && wavDurationSec(wav) > MAX_DECODE_SECONDS) {
    return {
      ...plan,
      decodeWav: wavSliceFromFrame(wav, assembly.decodedSamples),
      tailOnly: true,
      prefixText: assembly.committedRaw,
    };
  }
  return { ...plan, salvageText: assembly.committedRaw, salvageChunks: assembly.chunks || [] };
}

// Remote STT for a take or a kept recording: one request, or pieces of at
// most 5 minutes for a longer take (chunked-decode.js transcribeRemote). Each
// request gets its own retries, so a piece the service blinked on doesn't
// re-send — and re-bill — the pieces already done. Resolves to
// { text, partial: false, stale? }.
/**
 * @param {Buffer} wav
 * @param {IpcServiceConfig} sttCfg the STT settings
 * @param {AbortSignal} signal
 * @param {() => boolean} stale
 * @param {NonNullable<NonNullable<Parameters<typeof withRetry>[1]>["onRetry"]>} [onRetry] withRetry's
 */
function transcribeRemoteTake(wav, sttCfg, signal, stale, onRetry) {
  return transcribeRemote(wav, {
    runTranscribe: (piece) => withRetry(() => route.transcribe(piece, sttCfg, signal), { stale, onRetry, signal }),
    stale,
  });
}

// Run the final transcription with the estimated transcribing bar. The builtin
// decoder is one opaque blocking call, so the bar is elapsed time against the
// audio duration times the learned decode speed; this helper owns that plumbing
// (model preload, ticker lifecycle, RTF sample) so processTake() stays a readable
// phase list. Remote STT (network-bound, no meaningful local estimate) skips
// the estimate and keeps the indeterminate pulse. `stale` mutes sends from a
// cancelled/superseded session; the ticker itself dies in `finally` regardless.
//
// `assembly` (builtin only) is the live-preview snapshot when its committed
// chunk decodes cover the recording's first `decodedSamples` samples intact:
// then only the tail past that coverage is decoded and joined onto the
// committed text, so stop→transcript stays near-constant however long the
// dictation ran. Without a usable snapshot (preview machinery broken, remote
// STT, no chunk committed yet) the whole recording is decoded.
//
// The builtin decode goes through chunked-decode.js (why: see there). If the
// worker dies part-way, every word already decoded — the committed text, the
// finished pieces, and a broken snapshot's chunks for the ranges that failed —
// comes back with `partial: true` instead of an error. `terms` is the user's
// vocabulary, whose capitals a join between pieces keeps (util/join-text.js).
// Resolves to { text, partial }.
/**
 * @param {Buffer} wav
 * @param {IpcServiceConfig} sttCfg the STT settings
 * @param {AbortSignal} signal
 * @param {() => boolean} stale
 * @param {Assembly | null} assembly
 * @param {string[]} [terms]
 * @returns {Promise<{ text: string, partial: boolean }>}
 */
async function transcribeWithEstimate(wav, sttCfg, signal, stale, assembly, terms = []) {
  const rtf = sttCfg.engine === "builtin" ? getSttRtf() : null;
  const { decodeWav, tailOnly, prefixText, salvageText, salvageChunks } = decodePlan(wav, rtf ? assembly : null);
  if (rtf) {
    // Load the model BEFORE starting the clock: a cold load (first dictation,
    // post-idle-unload, worker restart) takes seconds and would both freeze
    // the bar at its cap and poison the persisted RTF sample with load time
    // that isn't decode speed. Idempotent — route.transcribe re-runs it as a
    // no-op. A load that fails can't decode anything, but the words the live
    // preview already decoded are still the user's: deliver those.
    try {
      await withRetry(() => engines.ensureStt(sttCfg.builtin.model), {
        stale,
        signal,
        onRetry: retryNotice("transcribing", "STT model load"),
      });
    } catch (err) {
      const recovered = prefixText || salvageText;
      if (!recovered) throw err;
      logger.error("STT model load failed; delivering the live-preview text:", /** @type {Error} */ (err).message);
      return { text: recovered, partial: true };
    }
    if (stale()) return { text: "", partial: false };
    // An effectively empty tail (stop landed right on a chunk boundary):
    // the committed text IS the transcript, no decode needed.
    if (tailOnly && wavDurationSec(decodeWav) < 0.05) {
      if (!stale()) sendProgress("transcribing", 1);
      return { text: prefixText, partial: false };
    }
  }
  const durationSec = wavDurationSec(decodeWav);
  const startedAt = Date.now();
  const elapsedSec = () => (Date.now() - startedAt) / 1000;
  const tick = rtf
    ? setInterval(() => {
        if (stale()) return;
        sendProgress("transcribing", rtf.progressAt(elapsedSec(), durationSec));
      }, STT_PROGRESS_TICK_MS)
    : null;
  try {
    if (!rtf) {
      // Remote STT: one upload, as the HTTP API expects (pieces for a take
      // too long for one) — another one if the service blinked.
      const { text } = await transcribeRemoteTake(
        decodeWav,
        sttCfg,
        signal,
        stale,
        retryNotice("transcribing", "STT request")
      );
      return { text, partial: false };
    }
    // The RTF sample comes from the worker's own decode timing, not wall
    // clock: elapsed here also contains queueing behind an in-flight
    // live-preview decode on the single STT worker, which would drag the
    // estimate high on exactly the common case (live preview is on by
    // default). The bar's ticker above still runs on wall clock — that IS
    // what the user is waiting through. Pieces' timings add up to the whole.
    /** @type {number | null} */
    let decodeMs = null;
    const result = await transcribeChunked(decodeWav, {
      runTranscribe: (piece, opts) => route.transcribe(piece, sttCfg, signal, opts),
      restartStt: engines.restartStt,
      prefixText,
      salvageChunks,
      salvageText,
      terms,
      // A tail after committed text is decoded as before: the measurement
      // behind wholeTake is of whole takes.
      wholeTake: !tailOnly,
      stale,
      onDecodeMs: (ms) => {
        decodeMs = (decodeMs || 0) + ms;
      },
      log: logger,
    });
    if (!stale()) {
      // A partial run's timings cover only some of the audio: don't learn from it.
      if (decodeMs !== null && !result.partial) rtf.record(durationSec, decodeMs / 1000);
      // The estimate never reaches 1 on its own (capped); on success, let the
      // bar visibly complete instead of always vanishing short of the end.
      sendProgress("transcribing", 1);
    }
    return { text: result.text, partial: result.partial };
  } finally {
    if (tick) clearInterval(tick);
  }
}

// Live-preview chunk decodes go through the same piecewise decoding as the
// final pass (chunked-decode.js): a committed chunk's text is reused verbatim
// in the final transcript, and a chunk holding two sentences is exactly what
// makes the built-in model drop one of them. A chunk that decodes only in part
// throws, so live-preview.js marks the snapshot broken and the final pass
// decodes that audio again rather than committing a hole. Built-in only:
// live-preview.js never decodes for remote STT.
/**
 * @param {Buffer} wav
 * @param {IpcServiceConfig} sttCfg the STT settings
 * @param {AbortSignal} [signal]
 * @returns {Promise<string>}
 */
async function transcribeLive(wav, sttCfg, signal) {
  const result = await transcribeChunked(wav, {
    runTranscribe: (piece, opts) => route.transcribe(piece, sttCfg, signal, opts),
    restartStt: engines.restartStt,
    stale: () => !!signal?.aborted,
    // A chunk that fails is decoded again by the final pass; a recovery pass
    // here would only compete with the recording's next chunk.
    recover: false,
  });
  if (result.stale) throw cancelledError("aborted");
  if (result.partial) {
    const err = /** @type {Error & { partialText?: string }} */ (new Error("live chunk decode incomplete"));
    if (result.text) err.partialText = result.text;
    throw err;
  }
  return result.text;
}

module.exports = { transcribeWithEstimate, transcribeRemoteTake, transcribeLive, decodePlan };
