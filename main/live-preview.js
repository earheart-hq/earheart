// Live preview: the streaming partial transcript shown while recording — a
// side-channel state machine separate from the pipeline's authoritative
// record→transcribe→clean→deliver flow, which just wires it.
//
// Append-only chunking is what keeps DECODE cost flat: the overlay ships audio
// in chunks and we re-decode only the current in-progress chunk, so decode cost
// is bounded by one chunk — not the whole growing buffer, which was O(n²) and
// stalled the app after ~30s. The accumulator comments below describe the
// resulting state.
//
// Cleanup, by contrast, re-cleans the WHOLE committed transcript on each pause
// rather than appending per-chunk: `clean(a) + clean(b)` reads very differently
// from `clean(a + b)` (filler removal, sentence merging and punctuation all need
// surrounding context), so cleaning the whole thing is what makes the live
// cleaned line track the authoritative final whole-text clean. It's O(n) but
// gated to pauses and drop-if-busy, so it stays cheap in practice.
//
// All best-effort: failures are logged for diagnosis but must never interrupt
// the dictation. Cleanup retries back off while the engine is failing.
//
// Beyond the on-screen preview, the committed chunk decodes double as the
// FINAL transcript's prefix: snapshotFinal() hands the pipeline the committed
// text plus how many samples it covers, so the final pass only decodes the
// audio tail instead of re-decoding the whole recording. That works even with
// the preview display off (the overlay still commits chunks; nothing is
// painted). Integrity is tracked per commit — each final chunk must start
// exactly where decoded coverage ends (`fromSample === decodedSamples`), decode
// successfully, and come back with text unless the overlay is sure nobody spoke
// in it (`hasSpeech === false`), else the snapshot is marked broken and the
// final pass falls back to the full decode. Never lose the user's words.
//
// Dependencies are injected so the module stays free of the pipeline's private
// session/state and is unit-testable:
//   runTranscribe(wav, cfg.stt, signal) -> Promise<string>
//   runCleanup(raw, cfg.cleanup, signal) -> Promise<string>
//   sendToOverlay(channel, payload)
//   getSettings() -> settings object
//   isCurrent(sid) -> true iff sid is the active, still-recording session

const { wavBytes, wavSampleFrames } = require("./util/wav");
const { joinText, vocabularyTerms } = require("./util/join-text");

// Words compared for content only: two decodes of the same audio agree on the
// words but not always on their capitalization or punctuation.
/**
 * @param {string} w
 * @returns {string}
 */
function normWord(w) {
  return w.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

// The part of the in-progress decode that a commit did NOT take over.
//
// A forced boundary cuts BEHIND the audio the last in-progress tick already
// painted — the overlay moves it back to the quietest moment in the preceding
// seconds (see renderer/overlay.js) — so `committed`, the decode of the chunk
// up to that boundary, stops short of `live`, the decode of everything recorded
// at the last tick. Dropping the live tail outright would blink those trailing
// words off the overlay until the next tick decoded them again; this keeps them
// on screen until the next in-progress decode replaces them for real.
//
// Text is the only thing the two decodes can be aligned on (they share audio,
// not offsets), so the leftover is trusted only when one word sequence really is
// a prefix of the other. Any disagreement over the shared words means the
// alignment is guesswork, and a wrong guess would duplicate words on screen —
// so that falls back to "", the same one-tick blink as before.
/**
 * @param {string} live
 * @param {string} committed
 * @returns {string}
 */
function residualTail(live, committed) {
  if (!live) return "";
  const liveWords = live.split(/\s+/);
  const committedWords = committed ? committed.split(/\s+/) : [];
  const shared = Math.min(liveWords.length, committedWords.length);
  for (let i = 0; i < shared; i++) {
    if (normWord(liveWords[i]) !== normWord(committedWords[i])) return "";
  }
  return liveWords.slice(committedWords.length).join(" ");
}

/**
 * One send of a live-preview chunk from the overlay (see handleAudio). The
 * IPC guard requires `seq`, `final` and `wav` (main/ipc-payloads.js).
 * `fromSample` and `hasSpeech` are still checked where they are read: a
 * chunk without them must not count as contiguous, speech-free coverage.
 * @typedef {{ seq: number, final: boolean, fromSample?: number, hasSpeech?: boolean, wav: IpcAudio }} PartialAudio
 */

/** @typedef {{from: number, to: number, text: string}} CommittedChunk a committed chunk's text and the samples it covers */
/** @typedef {Error & {partialText?: string}} PartialDecodeError what transcribeLive throws for a chunk decoded only in part */

/**
 * @param {{
 *   runTranscribe: (wav: Buffer, stt: IpcSettingsValue, signal: AbortSignal) => Promise<string>,
 *   runCleanup: (raw: string, cleanup: IpcSettingsValue, signal: AbortSignal) => Promise<string>,
 *   sendToOverlay: import("./windows").EventSender,
 *   getSettings: () => IpcSettings,
 *   isCurrent: (sid: number) => boolean,
 *   onError?: (err: unknown) => void,
 *   onCleanupError?: (err: unknown) => void,
 *   canCleanup?: (cleanup: object) => boolean,
 * }} deps
 */
function createLivePreview({
  runTranscribe,
  runCleanup,
  sendToOverlay,
  getSettings,
  isCurrent,
  onError,
  onCleanupError,
  canCleanup = /** @type {(cleanup: object) => boolean} */ (() => true),
}) {
  const reportError = onError || (() => {});
  // Count rather than a flag: a committed-chunk decode may legitimately overlap
  // an in-progress one (finals skip drop-if-busy — see handleAudio), and two
  // finishing out of order must not free the busy state early.
  let sttInFlight = 0;
  let cleanupBusy = false;
  /** @type {AbortController | null} */
  let abortController = null; // aborts in-flight partial work when recording ends
  // The last partial-error message we surfaced. A persistent failure (e.g. the
  // model isn't downloaded) recurs every tick; dedupe so it's logged once, and
  // reset on any successful decode so a later, different failure still surfaces.
  let lastErrorLogged = "";

  // Decode accumulators — append-only; only the in-progress chunk is re-decoded,
  // so decode cost stays flat however long the dictation runs.
  let committedRaw = ""; // text from finalized chunks (never re-decoded)
  let liveRaw = ""; // decode of the current in-progress chunk (replaced each tick)
  // On commit it is not cleared but cut back to whatever the committed chunk
  // left over (see residualTail), so a forced boundary can't un-paint words.
  let lastSeq = -1; // highest chunk seq we've committed
  // Final-assembly bookkeeping: committedRaw covers exactly the recording's
  // first `decodedSamples` samples — unless `broken`, which flags any hole in
  // that coverage (a final chunk dropped, failed, or arriving out of order).
  let decodedSamples = 0;
  let broken = false;
  // Every committed chunk that produced text, with the samples it covers —
  // kept even once `broken`: those are still words the user said, and the
  // final pass fills any range it fails to decode from them.
  /** @type {CommittedChunk[]} */
  let committedChunks = [];
  // Cleanup change marker — the trimmed committedRaw snapshot the last cleanup
  // pass consumed. The cleaned text isn't stored (it's sent straight to the
  // overlay); this is all the cleanup side keeps. Always a trimmed value, so the
  // skip and re-arm guards both compare cleanTarget() against it in lock-step.
  let lastCleanedRaw = "";
  let cleanupFailures = 0;
  let lastCleanupErrorLogged = "";
  /** @type {ReturnType<typeof setTimeout> | null} */
  let pauseTimer = null; // fires a cleanup pass once a chunk has committed + settled

  function reset() {
    committedRaw = "";
    liveRaw = "";
    lastSeq = -1;
    lastCleanedRaw = "";
    cleanupFailures = 0;
    lastCleanupErrorLogged = "";
    decodedSamples = 0;
    broken = false;
    committedChunks = [];
  }

  function cancel() {
    if (abortController) {
      abortController.abort();
      abortController = null;
    }
    if (pauseTimer) {
      clearTimeout(pauseTimer);
      pauseTimer = null;
    }
    // Don't force-clear cleanupBusy: an in-flight cleanup clears it in its own
    // finally (and its aborted signal makes it drop its result). Clearing it here
    // would let a new session start a second concurrent cleanup on the engine
    // worker before the old one returns. sttInFlight is cleared so the next
    // session's raw preview isn't gated on a slow in-flight transcribe.
    sttInFlight = 0;
    reset();
  }

  // The committed transcript and the exact sample coverage it stands for, for
  // the pipeline's final assembly. Read BEFORE cancel() (which resets it).
  function snapshotFinal() {
    return {
      committedRaw: committedRaw.trim(),
      decodedSamples,
      broken,
      chunks: committedChunks.map((c) => ({ ...c })),
    };
  }

  // A partial is stale the moment its session ends, recording stops, or its work
  // is aborted — any of which means the result must be dropped, not shown.
  /**
   * @param {number} sid
   * @param {AbortSignal} signal
   */
  function stale(sid, signal) {
    return !isCurrent(sid) || signal.aborted;
  }

  function pushRaw() {
    const terms = vocabularyTerms(getSettings().cleanup);
    sendToOverlay("pipeline:partial", { kind: "raw", text: joinText(committedRaw, liveRaw, { terms }) });
  }

  // The committed transcript a cleanup pass would clean. Trimmed so it compares
  // cleanly against lastCleanedRaw; the skip guard and the re-arm guard both read
  // it, keeping "nothing new to clean" defined in exactly one place.
  function cleanTarget() {
    return committedRaw.trim();
  }

  // Handle one chunk's audio. `seq` identifies the chunk; `final` means this is
  // the last send of that chunk (commit it). A growing in-progress chunk arrives
  // as repeated non-final sends with the same seq. `fromSample` is the absolute
  // sample offset the chunk starts at — final assembly's contiguity check.
  /**
   * @param {number} sid
   * @param {PartialAudio} chunk
   */
  async function handleAudio(sid, { seq, final, fromSample, hasSpeech, wav: wavArrayBuffer }) {
    if (!isCurrent(sid)) return;
    const cfg = getSettings();
    if (cfg.stt.engine !== "builtin") return;
    // Drop-if-busy applies to in-progress ticks only (cosmetic, replaceable).
    // A final chunk is sent exactly once — dropping it would punch a hole in
    // the committed transcript and force the final pass back to a full decode
    // — so it always decodes (the worker serializes; at most one extra queues,
    // since commits are many seconds apart).
    if (sttInFlight > 0 && !final) return;
    // The preview display is optional; the chunk decodes feeding the final
    // assembly are not. With the display off only finals arrive (the overlay
    // sends no in-progress ticks), and nothing is painted.
    const display = !!cfg.stt.livePreview?.enabled;
    if (!abortController) abortController = new AbortController();
    const { signal } = abortController;
    sttInFlight++;
    let wav;
    try {
      wav = wavBytes(wavArrayBuffer);
      const raw = await runTranscribe(wav, cfg.stt, signal);
      if (stale(sid, signal)) return;
      lastErrorLogged = ""; // a decode succeeded; let the next failure surface
      const text = (raw || "").trim();

      if (final && seq > lastSeq) {
        // Freeze this chunk into the committed transcript and start fresh —
        // keeping any painted words the chunk's boundary stopped short of, so
        // the preview only ever grows.
        lastSeq = seq;
        committedRaw = joinText(committedRaw, text, { terms: vocabularyTerms(cfg.cleanup) });
        liveRaw = residualTail(liveRaw, text);
        // Contiguous coverage only: the chunk must start exactly where decoded
        // coverage ends. Anything else (an earlier final dropped or failed, an
        // out-of-order commit, an unparseable buffer) breaks the snapshot for
        // final assembly — the preview display above is unaffected.
        const frames = wavSampleFrames(wav);
        // A chunk the overlay heard speech in that decodes to nothing is the
        // same hole by another route: its samples would count as decoded and
        // never be looked at again, so the words in them would be gone from the
        // final transcript for good. Break the snapshot instead — the full
        // decode costs latency, losing the user's words costs the dictation.
        // (A silent chunk decoding to nothing is honest, and stays covered.)
        //
        // Only an explicit `false` buys that coverage: a payload that lost the
        // field on the way, or a renderer too old to send it, arrives as
        // undefined and must not be read as a promise that nobody spoke.
        const lostWords = !text && hasSpeech !== false;
        if (text && Number.isInteger(fromSample) && /** @type {number} */ (fromSample) >= 0 && frames > 0) {
          committedChunks.push({
            from: /** @type {number} */ (fromSample),
            to: /** @type {number} */ (fromSample) + frames,
            text,
          });
        }
        if (!broken && !lostWords && fromSample === decodedSamples && frames > 0) {
          decodedSamples = fromSample + frames;
        } else {
          broken = true;
        }
        if (display) {
          pushRaw();
          scheduleCleanup(sid, cfg, signal);
        }
      } else if (final) {
        // A final chunk at or behind the last committed one: a duplicate, or
        // one whose decode finished after a later chunk's. A repeat of a range
        // already kept changes nothing. Anything else can't extend the
        // contiguous coverage, so the snapshot breaks, and its words are kept
        // as exact-range salvage for the final pass.
        const frames = wavSampleFrames(wav);
        const valid = Number.isInteger(fromSample) && /** @type {number} */ (fromSample) >= 0 && frames > 0;
        if (!valid || !committedChunks.some((c) => c.from === fromSample && c.to === fromSample + frames)) {
          broken = true;
          if (text && valid)
            committedChunks.push({
              from: /** @type {number} */ (fromSample),
              to: /** @type {number} */ (fromSample) + frames,
              text,
            });
        }
      } else {
        // In-progress chunk: replace the live tail. A stale in-progress result
        // for an already-committed seq must not resurrect its text.
        if (seq <= lastSeq) return;
        if (text === liveRaw) return;
        liveRaw = text;
        if (display) pushRaw();
      }
    } catch (err) {
      // A failed partial is cosmetic for the preview — but a failed FINAL chunk
      // means the committed transcript is missing words, so final assembly must
      // fall back to the full decode.
      //
      // Only for a chunk still belonging to this recording, though. The state
      // below is shared across dictations and cancel() resets it, so a decode
      // that fails after its own session ended would otherwise mark the NEXT
      // dictation broken and cost it the tail-only decode for nothing. The
      // session it really belonged to already had its snapshot read before the
      // reset, so nothing is lost by staying quiet here.
      if (final && !stale(sid, signal)) {
        broken = true;
        // biome-ignore format: the formatter would move the cast off `err`, out of the parentheses
        const text = (/** @type {PartialDecodeError | null | undefined} */ (err)?.partialText || "").trim();
        const frames = wav && wavSampleFrames(wav);
        // A partial final decode recovered some words, but not enough to trust
        // as contiguous coverage. Keep those words only as exact-range salvage
        // for a later full decode, once per final sequence.
        if (
          text &&
          seq > lastSeq &&
          Number.isInteger(fromSample) &&
          /** @type {number} */ (fromSample) >= 0 &&
          /** @type {number} */ (frames) > 0
        ) {
          lastSeq = seq;
          committedRaw = joinText(committedRaw, text, { terms: vocabularyTerms(cfg.cleanup) });
          committedChunks.push({
            from: /** @type {number} */ (fromSample),
            to: /** @type {number} */ (fromSample) + /** @type {number} */ (frames),
            text,
          });
          liveRaw = residualTail(liveRaw, text);
          if (display) pushRaw();
        }
      }
      // Report (deduped) instead of eating it silently: a persistently blank
      // preview is almost always a surfaced-here error (model loading, not
      // downloaded, or a decode failure).
      const msg = /** @type {Error | null | undefined} */ (err)?.message || String(err);
      if (msg !== lastErrorLogged) {
        lastErrorLogged = msg;
        reportError(err);
      }
    } finally {
      // Same reasoning as the catch, same staleness test: cancel() already
      // zeroed the counter for the next session, and letting a decode from a
      // torn-down one decrement it again would under-count the new session's
      // in-flight work — weakening drop-if-busy into queueing a redundant decode
      // on the single STT worker. Nothing leaks by skipping it: every path that
      // makes a request stale runs through cancel(), which zeroes the counter.
      if (!stale(sid, signal)) sttInFlight = Math.max(0, sttInFlight - 1);
    }
  }

  // After a chunk commits and the dictation settles for the pause window,
  // re-clean the WHOLE committed transcript and replace the cleaned line with the
  // result. Cleaning the whole thing (rather than appending per-chunk) is what
  // makes the live cleaned line read like the authoritative final clean.
  /**
   * @param {number} sid
   * @param {IpcSettings} cfg
   * @param {AbortSignal} signal
   */
  function scheduleCleanup(sid, cfg, signal) {
    // Only clean live when cleanup is on and runs in-process: a remote cleanup
    // endpoint shouldn't be hit repeatedly mid-dictation. The final pass on stop
    // still cleans the whole authoritative transcript regardless of engine.
    if (!cfg.cleanup.enabled || cfg.cleanup.engine !== "builtin" || !canCleanup(cfg.cleanup)) return;
    if (pauseTimer) clearTimeout(pauseTimer);
    const pauseMs = cfg.stt.livePreview?.cleanupPauseMs || 1000;
    // New commits must not bypass backoff while the engine is failing.
    const retryMs = cleanupFailures ? Math.min(30000, 1000 * 2 ** Math.min(cleanupFailures - 1, 5)) : 0;
    pauseTimer = setTimeout(
      () => {
        pauseTimer = null;
        runCleanupPass(sid, cfg, signal);
      },
      Math.max(pauseMs, retryMs)
    );
  }

  /**
   * @param {number} sid
   * @param {IpcSettings} cfg
   * @param {AbortSignal} signal
   */
  async function runCleanupPass(sid, cfg, signal) {
    if (stale(sid, signal) || !canCleanup(cfg.cleanup)) return;
    if (cleanupBusy) return; // drop-if-busy
    const toClean = cleanTarget();
    if (!toClean || toClean === lastCleanedRaw) return; // nothing new committed to clean
    cleanupBusy = true;
    try {
      const cleaned = await runCleanup(toClean, cfg.cleanup, signal);
      if (stale(sid, signal)) return; // lastCleanedRaw unchanged; a later pass retries
      const text = (cleaned || "").trim();
      // Send first, then mark this snapshot cleaned. Advancing the marker only
      // AFTER the send means a thrown send (e.g. the overlay was torn down at
      // end-of-recording) falls through to catch with lastCleanedRaw un-advanced,
      // so the next pause retries instead of silently dropping the cleaned line.
      // An empty result is still a successful pass — it skips the send but still
      // advances the marker, so a filler-only chunk that cleans to nothing isn't
      // re-cleaned forever. Only the catch (failure) and stale paths leave the
      // marker behind to retry.
      if (text) {
        sendToOverlay("pipeline:partial", { kind: "cleaned", text });
      }
      lastCleanedRaw = toClean;
      cleanupFailures = 0;
      lastCleanupErrorLogged = "";
    } catch (err) {
      if (stale(sid, signal)) return; // expected cancellation, not an engine fault
      cleanupFailures++;
      const msg = /** @type {Error | null | undefined} */ (err)?.message || String(err);
      if (msg !== lastCleanupErrorLogged) {
        lastCleanupErrorLogged = msg;
        if (onCleanupError) onCleanupError(err);
      }
      // Keep the raw tail and retry with backoff; never interrupt dictation.
    } finally {
      cleanupBusy = false;
      // More may have committed while we were cleaning; if so, re-clean after the
      // next pause. Bail if stale (cancelled/ended) so a dead pass can't re-arm.
      if (!stale(sid, signal) && cleanTarget() !== lastCleanedRaw) {
        scheduleCleanup(sid, cfg, signal);
      }
    }
  }

  return { handleAudio, cancel, snapshotFinal };
}

module.exports = { createLivePreview };
