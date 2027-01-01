// Built-in STT decoding in pieces: a recording reaches the worker one stretch
// of speech at a time — cut at the pauses between utterances, and never more
// than MAX_DECODE_SECONDS at once (see util/split-silence.js) — decoded one
// after another and joined in order. A fragment left by a hesitation rides
// with its neighbour, and noise is never decoded on its own.
//
// Why: one decode over several utterances is unsafe twice over. The shipped
// Parakeet int8 model drops whole sentences when two of them share a decode,
// so a long buffer silently loses a growing share of the words (#168); and
// under Electron's utilityProcess the worker exits outright on a single
// buffer of ~3 minutes (#169). Measurements: docs/long-recordings.md. Both the final transcription and the live preview's chunk decodes
// (whose committed text is reused verbatim in the final transcript) go
// through here.
//
// Why the pieces are driven from here rather than inside the worker: a piece
// that finished is text in this process, so it survives the worker dying on a
// later one. A piece whose worker died or went silent is retried once on a
// fresh worker; one that still fails is set aside and the rest carry on, then
// every piece set aside gets one more pass at the end. One that fails that too
// is left out, so the user gets every word that could be decoded — marked
// `partial` — rather than an error (golden rule 8: never lose the user's words).
//
// The final pass over a take within MAX_DECODE_SECONDS (`wholeTake`) decodes
// it whole as well, and keeps that unless the pieces hold far more words: see
// wholeOrPieces.
//
// Dependency-injected like live-preview.js, so it runs without Electron: the
// pipeline passes the real route.transcribe, and scripts/eval-long-decode.js a
// bare worker host.

const {
  splitPoints,
  fitCap,
  pauseSpans,
  pauseCut,
  mergedRuns,
  soundSecondsFromMerged,
  squeezeFromMerged,
  QUIET_RMS,
} = require("./util/split-silence");
const { joinAll } = require("./util/join-text");
// The overlay loads renderer/speech-probe.js as a plain <script>
// (renderer/overlay.html); its CommonJS export guard lets the main process
// apply the same speech verdict.
const { containsSpeech, steadyBackground } = require("../renderer/speech-probe");
const {
  encodeWav,
  toPcm16,
  wavSlice,
  wavToFloat32,
  wavPcm16,
  pcm16ToFloat32,
  wavSampleFrames,
  wavDurationSec,
  SAMPLE_RATE,
} = require("./util/wav");

/** @import { PauseSpan, Samples } from "./util/split-silence" */
/** @typedef {{from: number, to: number, text: string}} SalvageChunk a committed live-preview chunk, in take frames */
/**
 * The dictation options planPieces passes on to util/split-silence.js.
 * @typedef {{minSoundSec: number, minUtteranceSec: number, keepPauseSec: number, quietRms?: number}} PieceShape
 */
/**
 * A caught error as the decode reads it: whatever the worker or route threw.
 * @typedef {{message?: string, code?: string, exitCode?: number} | null | undefined} CaughtError
 */
/**
 * @typedef {{text: string, partial: boolean, stale?: boolean, pieces: Piece[], chose?: "whole" | "pieces"}} ChunkedResult
 */

// Longest audio one worker decode may receive when the speech has no pause to
// cut at. Pauses do the real work; this is the backstop — a cap alone, even at
// 20 s, still loses words ("Why pauses, not just a shorter buffer" in
// docs/long-recordings.md). Also well clear of the ~3-minute single buffer
// that kills the worker (#169).
const MAX_DECODE_SECONDS = 20;

// Dictation, unlike read speech, hesitates mid-sentence and clicks between
// thoughts; cutting at every one of those pauses decoded fragments with no
// context into wrong and invented words ("Dictation: hesitations and noise"
// in docs/long-recordings.md). So, for the app:
//
// Sound shorter than this with quiet around it is noise (a click, a tap, the
// hotkey) — part of the pause, never a piece. A word lights more than this.
const MIN_SOUND_SEC = 0.15;
// A stretch with less speech than this is a fragment and joins its nearest
// neighbour instead of being decoded alone.
const MIN_UTTERANCE_SEC = 2;
// Inside a merged piece, a pause longer than this reaches the decoder
// shortened to it: still a clear pause, without spending the cap on silence.
const KEEP_PAUSE_SEC = 0.5;

// The options that turn all of the above off: cut at every pause and decode
// every piece, as before. scripts/eval-long-decode.js measures against it.
const EVERY_PAUSE = Object.freeze({ minSoundSec: 0, minUtteranceSec: 0, keepPauseSec: Infinity });

// After this many pieces in a row failed even their retry, the worker is not
// coming back for this recording: stop paying a model reload per piece.
const MAX_CONSECUTIVE_FAILURES = 2;

// The worker itself died or wedged — worth one more try on a fresh process.
// Anything else is an error the worker replied with, and would just repeat.
// Takes the caught error or a failed piece, which keeps that error's code.
/**
 * @param {CaughtError | Piece} failure
 * @returns {boolean}
 */
function retryable(failure) {
  return failure?.code === "ENGINE_EXITED" || failure?.code === "ENGINE_TIMEOUT";
}

// [from, to) frame ranges covering the whole WAV — one per stretch of speech
// between pauses, each at most maxSec — and the samples they index.
// Committed chunk boundaries are cut points too, so every salvage chunk
// covers whole pieces (see assemble). A salvage cut can land inside a merged
// piece's long pause, where the decoder won't squeeze the half left at the
// piece's edge, so every range is held to the cap again (fitCap). Each range keeps the index of the pause/cap range it came
// from (`group`): a dead worker is counted once per group, so salvage cuts
// can't make one bad stretch look like two.
//
// `floats(from, to)` is a range's samples as floats in [-1, 1], made when
// that piece is decoded (see takeSamples).
/**
 * @param {Buffer} wav
 * @param {number} maxSec
 * @param {number | undefined} minPauseSec
 * @param {SalvageChunk[]} salvageChunks
 * @param {PieceShape} shape
 * @returns {{ranges: [number, number, number][], floats: (from: number, to: number) => Float32Array, sampleRate: number, chunks: SalvageChunk[]}}
 */
function planPieces(wav, maxSec, minPauseSec, salvageChunks, shape) {
  const frames = wavSampleFrames(wav);
  if (!frames) return { ranges: [[0, 0, 0]], floats: () => new Float32Array(0), sampleRate: SAMPLE_RATE, chunks: [] };
  const { samples, sampleRate, quietRms, floats } = takeSamples(wav);
  shape = { ...shape, quietRms };
  const natural = splitPoints(samples, sampleRate, { maxSec, minPauseSec, ...shape });
  const cuts = new Set(natural);
  salvageChunks = snapChunks(salvageChunks, samples, sampleRate, frames, { minPauseSec, ...shape });
  for (const c of salvageChunks) {
    for (const edge of [c.from, c.to]) if (edge > 0 && edge < frames) cuts.add(edge);
  }
  const salvaged = [0, ...[...cuts].sort((a, b) => a - b), frames];
  if (salvageChunks.length) {
    for (let i = 1; i < salvaged.length; i++) {
      for (const cut of fitCap(samples, sampleRate, salvaged[i - 1], salvaged[i], { maxSec, minPauseSec, ...shape }))
        cuts.add(cut);
    }
  }
  const edges = [0, ...[...cuts].sort((a, b) => a - b), frames];
  /** @type {[number, number, number][]} */
  const ranges = [];
  let group = 0;
  for (let i = 1; i < edges.length; i++) {
    const from = edges[i - 1];
    while (group < natural.length && natural[group] <= from) group++;
    ranges.push([from, edges[i], group]);
  }
  return { ranges, floats, sampleRate, chunks: salvageChunks };
}

// How far a committed chunk's edge may sit outside a pause and still be moved
// to it: the tail of a word, not a word.
const SALVAGE_SNAP_SEC = 0.3;

// A broken snapshot's chunks with every edge that lies in a pause, or within
// SALVAGE_SNAP_SEC of one, moved to that pause's cut (pauseCut, where the
// splitter itself would cut). The overlay commits a chunk when the last 0.3 s
// it holds is quiet on average, which can be the fading end of a word just
// before the pause rather than the pause: the reporting take committed at
// 5.2 s with the pause at 5.29-5.69 s. Cut there, the final pass decoded the
// rest of "this" as a 0.2 s piece of its own, and anywhere from 5.0 to 5.3 s
// the model read that sliver as a stray "J.", "Yes." or "Mm." and the piece
// before it lost the sentence it ended with (docs/long-recordings.md). Moved,
// the chunk still covers whole pieces; at most that fading tail changes
// sides. A chunk that lies inside one pause would shrink to nothing, so it
// keeps its edges: it holds only silence, which is never decoded anyway.
// Chunks are returned in order without overlaps (orderedChunks).
/**
 * @param {SalvageChunk[]} salvageChunks
 * @param {Samples} samples
 * @param {number} sampleRate
 * @param {number} frames
 * @param {{minPauseSec?: number, quietRms?: number, minSoundSec?: number}} opts
 * @returns {SalvageChunk[]}
 */
function snapChunks(salvageChunks, samples, sampleRate, frames, { minPauseSec, quietRms, minSoundSec }) {
  const chunks = orderedChunks(salvageChunks);
  if (!chunks.length) return chunks;
  const pauses = pauseSpans(samples, sampleRate, {
    minPauseSec: Number.isFinite(minPauseSec) ? minPauseSec : undefined,
    quietRms,
    minSoundSec,
  });
  const reach = SALVAGE_SNAP_SEC * sampleRate;
  /** @type {(edge: number) => number} */
  const snap = (edge) => {
    if (edge <= 0 || edge >= frames) return edge;
    /** @type {PauseSpan | null} */
    let best = null;
    let bestDistance = Infinity;
    for (const span of pauses) {
      const distance = edge < span[0] ? span[0] - edge : edge > span[1] ? edge - span[1] : 0;
      if (distance <= reach && distance < bestDistance) {
        best = span;
        bestDistance = distance;
      }
    }
    return best ? pauseCut(best) : edge;
  };
  /** @type {SalvageChunk[]} */
  const out = [];
  for (const c of chunks) {
    let from = snap(c.from);
    let to = snap(c.to);
    if (to <= from) [from, to] = [c.from, c.to];
    if (!out.length || from >= /** @type {SalvageChunk} */ (out.at(-1)).to) out.push({ ...c, from, to });
  }
  return out;
}

// PCM16 full scale: wavToFloat32 divides by this.
const PCM16_SCALE = 32768;

// A take's samples for planning, without a float copy of the whole take: an
// hour is 57.6 M samples, 230 MB as floats, which was held for the whole
// decode next to the 115 MB WAV (#427 M7). A mono take — every one the
// overlay records — is planned on the WAV's own PCM16 samples with the
// silence level scaled to match. The scale is a power of two, so every sum
// and comparison in util/split-silence.js comes out exactly as it does on
// floats, and so do the cuts (pinned by test/chunked-decode.test.js). A piece
// becomes floats only when it is decoded. Anything else (more than one
// channel, mixed down) keeps the float copy.
/**
 * @param {Buffer} wav
 * @returns {{samples: Samples, sampleRate: number, quietRms: number, floats: (from: number, to: number) => Float32Array}}
 */
function takeSamples(wav) {
  const { pcm, channels, sampleRate } = wavPcm16(wav);
  if (channels === 1) {
    return {
      samples: pcm,
      sampleRate,
      quietRms: QUIET_RMS * PCM16_SCALE,
      floats: (from, to) => pcm16ToFloat32(pcm, from, to),
    };
  }
  const { samples } = wavToFloat32(wav);
  return { samples, sampleRate, quietRms: QUIET_RMS, floats: (from, to) => samples.subarray(from, to) };
}

// Silence put around a piece that heard speech but decoded to nothing, for
// its one second try: a fragment cut out mid-flow can come back once it has
// room to start and stop. Measured (docs/long-recordings.md) it rescued the
// words the lab lost that way; what stayed empty was a breath or click after
// a finished sentence, which the speech probe — biased toward "speech" on
// purpose — also calls speech.
const EMPTY_RETRY_PAD_SEC = 0.25;

// A long post-retry empty piece is immediately an EMPTY_SPEECH failure. A
// shorter one stays marked unconfirmed so a covering live-preview salvage range
// can supply its words, but either is incomplete when no range owns the gap.
const EMPTY_SPEECH_MAX_SEC = 2;

// Up to EMPTY_RETRY_PAD_SEC a side, but never past maxSec in total: the
// padded retry is a worker input like any other. Null when there is no room —
// then the retry would be the same audio, and decode the same.
/**
 * @param {Float32Array} samples
 * @param {number} maxSec
 * @param {number} rate
 * @returns {Buffer | null}
 */
function padded(samples, maxSec, rate) {
  const room = Math.floor((maxSec * rate - samples.length) / 2);
  const pad = Math.min(Math.round(EMPTY_RETRY_PAD_SEC * rate), room);
  if (pad <= 0) return null;
  return encodeWav(toPcm16(samples, pad), rate);
}

function emptySpeechError() {
  return Object.assign(new Error("speech decoded to no text"), { code: "EMPTY_SPEECH" });
}

// A piece whose words are missing: failed, or unconfirmed (speech heard,
// nothing decoded even padded).
/** @type {(p: Piece) => boolean | undefined} */
const isGap = (p) => !p.ok || p.unconfirmed;

// Salvage chunks in recording order, without overlaps: an overlapping chunk
// (only possible from out-of-order commits) is dropped rather than repeated.
/**
 * @param {SalvageChunk[]} salvageChunks
 * @returns {SalvageChunk[]}
 */
function orderedChunks(salvageChunks) {
  /** @type {SalvageChunk[]} */
  const out = [];
  for (const c of [...salvageChunks].sort((a, b) => a.from - b.from)) {
    if (!out.length || c.from >= /** @type {SalvageChunk} */ (out.at(-1)).to) out.push(c);
  }
  return out;
}

// The pieces' text in recording order. A committed live-preview chunk that
// covers a gap stands in for every piece under it: planPieces cut at its
// boundaries, so those pieces lie inside it — its words replace theirs,
// nothing lost, nothing repeated. Filling an unconfirmed gap doesn't make the
// result partial — those words are delivered; a failed piece still does.
/**
 * @param {Piece[]} pieces
 * @param {SalvageChunk[]} salvageChunks
 * @returns {(SalvageChunk | null)[]}
 */
function salvageOwners(pieces, salvageChunks) {
  if (!salvageChunks.length) return pieces.map(() => null);
  const chunks = orderedChunks(salvageChunks);
  /** @type {(SalvageChunk | null)[]} */
  const owners = new Array(pieces.length);
  let ci = 0;
  for (let pi = 0; pi < pieces.length; pi++) {
    const p = pieces[pi];
    while (ci < chunks.length && chunks[ci].to < p.toFrame) ci++;
    const c = chunks[ci];
    owners[pi] = c && c.from <= p.fromFrame && p.toFrame <= c.to ? c : null;
  }
  return owners;
}

// Words, for comparing two decodes of the same speech: whatever holds a
// letter or a digit (a lone dash or ellipsis is not a word).
/**
 * @param {string | undefined} text
 * @returns {number}
 */
function wordCount(text) {
  let n = 0;
  for (const w of String(text || "").split(/\s+/)) if (/[\p{L}\p{N}]/u.test(w)) n++;
  return n;
}

// A chunk's words beat the pieces decoded under it when those pieces came
// back with far fewer, measured against how much speech they hold. The
// shipped model's failure is dropping words, not inventing them (#168): the
// reporting take's 0-5.2 s decoded to "Okay." where the live preview had
// heard "Okay. Can you do another review? I need to make sure this", and
// nothing marked that piece as failed. "Far fewer" is
//   - at least SHORTFALL_MIN_WORDS words missing, and
//   - at least SHORTFALL_WORDS_PER_SEC missing per second of sound in the
//     pieces: half a word a second is a sixth of read speech's median rate
//     (3.0 words per second of sound on FLEURS en_us, slowest utterance 1.2),
//     so one or two words two decodes disagree on never qualify, while a
//     sentence lost from a few seconds of speech does;
// and the chunk's count must be one its sound could hold
// (SHORTFALL_MAX_WORDS_PER_SEC): a piece that is mostly silence is never
// overridden by a chunk claiming a sentence over it.
const SHORTFALL_MIN_WORDS = 2;
const SHORTFALL_WORDS_PER_SEC = 0.5;
const SHORTFALL_MAX_WORDS_PER_SEC = 4.5;

/**
 * @param {string} chunkText
 * @param {Piece[]} under
 * @returns {boolean}
 */
function shortfall(chunkText, under) {
  if (under.some(isGap)) return false;
  const heard = wordCount(chunkText);
  const decoded = under.reduce((n, p) => n + wordCount(p.text), 0);
  const sound = under.reduce((n, p) => n + (p.soundSec || 0), 0);
  const missing = heard - decoded;
  return (
    missing >= SHORTFALL_MIN_WORDS &&
    missing >= sound * SHORTFALL_WORDS_PER_SEC &&
    heard <= sound * SHORTFALL_MAX_WORDS_PER_SEC
  );
}

// The texts to join, in recording order (see joinAll).
/**
 * @param {Piece[]} pieces
 * @param {(SalvageChunk | null)[]} owners
 * @returns {(string | undefined)[]}
 */
function assemble(pieces, owners) {
  /** @type {Set<SalvageChunk>} */
  const standsIn = new Set();
  /** @type {Map<SalvageChunk, Piece[]>} */
  const under = new Map();
  pieces.forEach((p, i) => {
    const c = owners[i];
    if (!c) return;
    if (isGap(p)) standsIn.add(c);
    if (!under.has(c)) under.set(c, []);
    /** @type {Piece[]} */ (under.get(c)).push(p); // set just above
  });
  for (const [c, list] of under) {
    if (!standsIn.has(c) && shortfall(c.text, list)) {
      standsIn.add(c);
      for (const p of list) p.salvaged = true;
    }
  }
  /** @type {(string | undefined)[]} */
  const parts = [];
  pieces.forEach((p, i) => {
    const c = owners[i];
    if (c && standsIn.has(c)) {
      if (i === 0 || owners[i - 1] !== c) parts.push(c.text);
    } else if (!isGap(p)) {
      parts.push(p.text);
    }
  });
  return parts.filter(Boolean);
}

/**
 * One range's decode, as transcribePieces fills it in.
 * @typedef {object} Piece
 * @property {number} fromFrame
 * @property {number} toFrame
 * @property {number} group the pause/cap range it was cut from
 * @property {boolean} ok
 * @property {number} attempts
 * @property {string} [text]
 * @property {boolean} [skipped] passed over once the failure budget ran out
 * @property {boolean} [unconfirmed] speech heard, no text decoded
 * @property {boolean} [noise] nothing to hear: not decoded
 * @property {number} [soundSec] seconds of sound in the piece
 * @property {boolean} [salvaged] decoded far fewer words than the committed
 *   live-preview chunk over it heard, which stands in for it (see shortfall)
 * @property {string} [error]
 * @property {string} [code]
 * @property {number} [exitCode]
 */

/**
 * Decode `wav` one stretch of speech at a time.
 *
 * `prefixText` is trusted committed live-preview text that precedes `wav`
 * (always kept, even if every piece fails). `salvageChunks` are a broken
 * snapshot's committed chunks ({from, to, text}, in `wav` frames): a chunk
 * over a range the decode fails stands in for the pieces it covers (see
 * assemble). `salvageText`
 * is that snapshot's whole text, the last resort when nothing else came back.
 *
 * Throws only when nothing at all was recovered, so a model that isn't
 * installed still surfaces as an error rather than as an empty dictation. A
 * take with nothing to hear (dead air, steady room tone) is never decoded and
 * comes back as empty text.
 *
 * @param {Buffer} wav mono PCM16
 * @param {object} deps
 * @param {(wav: Buffer, opts: {onDecodeMs?: (ms: number) => void}) => Promise<string>} deps.runTranscribe
 * @param {() => void} [deps.restartStt] retire a wedged worker before retrying
 *   (engine hosts already retire it on the timeout, so this is a safeguard for
 *   a transcribe backend that doesn't)
 * @param {number} [deps.maxSec]
 * @param {number} [deps.minPauseSec] shortest pause cut at (Infinity: none)
 * @param {number} [deps.minSoundSec] shorter sound is noise (0: off)
 * @param {number} [deps.minUtteranceSec] less speech is a fragment (0: off)
 * @param {number} [deps.keepPauseSec] a merged piece's pauses reach the decoder at most this long
 * @param {string} [deps.prefixText]
 * @param {{from: number, to: number, text: string}[]} [deps.salvageChunks]
 * @param {string} [deps.salvageText]
 * @param {string[]} [deps.terms] the user's vocabulary: a capital at a join
 *   is kept for these words (util/join-text.js)
 * @param {() => boolean} [deps.stale] true once the session was cancelled
 * @param {(ms: number) => void} [deps.onDecodeMs] each piece's worker decode time
 * @param {{warn: Function}} [deps.log]
 * @param {boolean} [deps.recover] give pieces lost to a dying worker a second
 *   pass (off for live-preview chunks: the final pass decodes those again)
 * @param {boolean} [deps.wholeTake] a take within the cap is also decoded
 *   whole, and that decode kept unless the pieces hold far more words (see
 *   wholeOrPieces). The final pass's; off for live-preview chunks.
 * @returns {Promise<ChunkedResult>}
 */
async function transcribeChunked(wav, deps) {
  if (deps.wholeTake && wavDurationSec(wav) <= (deps.maxSec ?? MAX_DECODE_SECONDS)) return wholeOrPieces(wav, deps);
  return transcribePieces(wav, deps);
}

// A take within the cap, decoded in pieces and then, unless it was one piece
// anyway, whole. Measured on 177 short takes ("Short takes: one decode or
// pieces" in docs/long-recordings.md) neither is right on its own: pieces
// cut a sentence's hesitations into fragments the model reads with no
// context (stray "S", "Always", "can not be a little bit of a"), while one
// decode over two sentences sometimes drops one of them (#168). So the whole
// decode is kept unless the pieces hold far more words than it — the same
// "far more" as a salvage chunk's (shortfall): at least SHORTFALL_MIN_WORDS,
// and at least SHORTFALL_WORDS_PER_SEC per second of sound. Pieces that came
// back partial, or not at all, are compared the same way: what they lost
// counts against them. A whole decode that fails or comes back partial
// leaves the pieces' result as it was (or their error, when they had
// nothing). A take that is one piece anyway is decoded once. The whole
// decode reports no decode time, so the transcribing bar's realtime estimate
// keeps learning the piecewise decode it was calibrated on.
/**
 * @param {Buffer} wav
 * @param {Parameters<typeof transcribeChunked>[1]} deps
 * @returns {Promise<ChunkedResult>}
 */
async function wholeOrPieces(wav, deps) {
  const { prefixText = "", terms = [], stale = () => false, log } = deps;
  /** @type {(r: ChunkedResult, chose: "whole" | "pieces") => ChunkedResult} */
  const withPrefix = (r, chose) => ({ ...r, text: joinAll([prefixText, r.text], { terms }), chose });
  /** @type {ChunkedResult | null} */
  let pieces = null;
  /** @type {unknown} */
  let piecesError = null;
  try {
    pieces = await transcribePieces(wav, { ...deps, prefixText: "" });
  } catch (err) {
    piecesError = err;
  }
  if (pieces && (pieces.stale || pieces.pieces.length < 2)) return withPrefix(pieces, "pieces");
  /** @type {ChunkedResult | null} */
  let whole = null;
  try {
    whole = await transcribePieces(wav, {
      ...deps,
      minPauseSec: Number.POSITIVE_INFINITY,
      prefixText: "",
      salvageChunks: [],
      salvageText: "",
      onDecodeMs: undefined,
    });
  } catch (err) {
    log?.warn(
      "STT decode: the whole-take decode failed; keeping the pieces:",
      /** @type {CaughtError} */ (err)?.message
    );
  }
  if (stale()) return { text: "", partial: false, stale: true, pieces: pieces?.pieces || [] };
  // `usable` is only true when `whole` is set: the casts below rely on it.
  const usable = !!whole && !whole.partial && !whole.stale && !!whole.text;
  if (!pieces) {
    if (usable) return withPrefix(/** @type {ChunkedResult} */ (whole), "whole");
    // Nothing from either: the committed prefix, or the pieces' error.
    if (prefixText) return { text: prefixText, partial: true, pieces: [], chose: "pieces" };
    throw piecesError;
  }
  const sound = pieces.pieces.reduce((n, p) => n + (p.soundSec || 0), 0);
  const missing = usable ? wordCount(pieces.text) - wordCount(/** @type {ChunkedResult} */ (whole).text) : 0;
  const useWhole = usable && !(missing >= SHORTFALL_MIN_WORDS && missing >= sound * SHORTFALL_WORDS_PER_SEC);
  return useWhole ? withPrefix(/** @type {ChunkedResult} */ (whole), "whole") : withPrefix(pieces, "pieces");
}

/**
 * The piecewise decode behind transcribeChunked (its deps, wholeTake aside).
 * @param {Buffer} wav
 * @param {Parameters<typeof transcribeChunked>[1]} deps
 * @returns {Promise<{text: string, partial: boolean, stale?: boolean, pieces: Piece[]}>}
 */
async function transcribePieces(
  wav,
  {
    runTranscribe,
    restartStt = () => {},
    maxSec = MAX_DECODE_SECONDS,
    minPauseSec,
    minSoundSec = MIN_SOUND_SEC,
    minUtteranceSec = MIN_UTTERANCE_SEC,
    keepPauseSec = KEEP_PAUSE_SEC,
    prefixText = "",
    salvageChunks = [],
    salvageText = "",
    terms = [],
    stale = () => false,
    onDecodeMs,
    log,
    recover = true,
  }
) {
  const plan = planPieces(wav, maxSec, minPauseSec, salvageChunks, { minSoundSec, minUtteranceSec, keepPauseSec });
  /** @type {Piece[]} */
  const pieces = plan.ranges.map(([fromFrame, toFrame, group]) => ({
    fromFrame,
    toFrame,
    group,
    ok: false,
    attempts: 0,
  }));
  // Every producer in the app writes SAMPLE_RATE, but a piece is cut, squeezed
  // and re-encoded at the take's own rate, which the worker passes on too.
  const rate = plan.sampleRate;
  /** @type {unknown} */
  let firstError = null;
  let consecutiveFailures = 0;
  /** @type {number | null} */
  let lastFailedGroup = null; // the group the budget last counted

  // Decode `list` in order; false once the session went stale.
  /**
   * @param {Piece[]} list
   * @returns {Promise<boolean>}
   */
  async function decodePass(list) {
    consecutiveFailures = 0;
    lastFailedGroup = null;
    for (const piece of list) {
      if (stale()) return false;
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        piece.skipped = true;
        continue;
      }
      const pieceSamples = plan.floats(piece.fromFrame, piece.toFrame);
      const needsSoundCheck = minSoundSec > 0;
      const needsSqueeze = Number.isFinite(keepPauseSec);
      const merged = mergedRuns(pieceSamples, rate, { minSoundSec });
      // How much of the piece is sound: what its words are weighed against
      // when a committed chunk over it heard more (see shortfall).
      piece.soundSec = soundSecondsFromMerged(merged.runs);
      // Nothing a word could be made of — only noise, or silence: the model
      // would invent a word from it ("A", "You"), so it is not decoded at all.
      // The speech probe has the last say, so a low-gain voice that never
      // clears the silence level still reaches the decoder.
      //
      // A recording that is one piece — an accidental tap, a take of room
      // noise — is gated too, or "You." gets cleaned and pasted; the empty
      // text is the pipeline's "nothing heard".
      //
      // Every piece needs one more proof, though: the probe can't tell a voice
      // that never pauses from steady room tone, and its relative bar (3x its
      // own floor) misses quiet words over a fan. The last words of a take,
      // trailing off quieter than its start, never clear the silence level
      // and became a piece of their own that was dropped ("Cheese, tuna fish,
      // etc." at -20 dB; test/speech-gate.test.js). So a piece is dropped only
      // when it is dead air or holds one steady level throughout
      // (steadyBackground); a voice, even a whisper, rises and falls with
      // every syllable and is decoded. A model that isn't downloaded still
      // surfaces: callers load it (ensureStt) first.
      if (
        needsSoundCheck &&
        piece.soundSec < minSoundSec &&
        !containsSpeech(pieceSamples, rate) &&
        steadyBackground(pieceSamples, rate)
      ) {
        Object.assign(piece, { ok: true, text: "", noise: true });
        continue;
      }
      // A merged piece's long inner pauses are shortened for the decoder; any
      // other piece goes as recorded.
      const decodeSamples = needsSqueeze
        ? squeezeFromMerged(pieceSamples, rate, merged, { keepPauseSec, minPauseSec })
        : pieceSamples;
      // squeezeFromMerged hands back the same array when it dropped nothing.
      const squeezed = decodeSamples !== pieceSamples;
      let pieceWav;
      if (squeezed) pieceWav = encodeWav(toPcm16(decodeSamples), rate);
      else if (pieces.length === 1) pieceWav = wav;
      else pieceWav = wavSlice(wav, piece.fromFrame, piece.toFrame);
      let tries = 0;
      for (;;) {
        tries++;
        piece.attempts++;
        try {
          let text = ((await runTranscribe(pieceWav, { onDecodeMs })) || "").trim();
          if (!text && containsSpeech(pieceSamples, rate)) {
            // Speech in, nothing out: one more try with room around it. A still
            // empty piece is a gap unless a covering live-preview salvage chunk
            // supplies its words during final assembly.
            const paddedWav = padded(decodeSamples, maxSec, rate);
            if (paddedWav) {
              piece.attempts++;
              text = ((await runTranscribe(paddedWav, { onDecodeMs })) || "").trim();
            }
            if (!text) {
              const sec = (piece.toFrame - piece.fromFrame) / rate;
              if (sec > EMPTY_SPEECH_MAX_SEC) throw emptySpeechError(); // lost: fails the piece below
              piece.unconfirmed = true;
              log?.warn(
                `STT decode: piece ${(piece.fromFrame / rate).toFixed(1)}-${(piece.toFrame / rate).toFixed(1)}s ` +
                  `(${sec.toFixed(1)} s) heard speech but decoded to no text; awaiting covering salvage`
              );
            }
          }
          piece.ok = true;
          piece.text = text;
          break;
        } catch (err) {
          if (stale()) return false;
          const fromSec = (piece.fromFrame / rate).toFixed(1);
          const toSec = (piece.toFrame / rate).toFixed(1);
          log?.warn(
            `STT decode: piece ${fromSec}-${toSec}s attempt ${piece.attempts} failed:`,
            /** @type {CaughtError} */ (err)?.message,
            /** @type {CaughtError} */ (err)?.code
              ? `(${/** @type {NonNullable<CaughtError>} */ (err).code}${/** @type {NonNullable<CaughtError>} */ (err).exitCode !== undefined ? `, exit code ${/** @type {NonNullable<CaughtError>} */ (err).exitCode}` : ""})`
              : ""
          );
          // A timed-out worker is still stuck in the native decode: it must be
          // retired every time, or the retry — and on a last attempt, the next
          // piece or dictation — queues behind it. The host already retires it
          // on the timeout (host.js); this keeps the intent explicit here. An
          // exited one is already gone (the host re-forks on the next request).
          if (/** @type {CaughtError} */ (err)?.code === "ENGINE_TIMEOUT") restartStt();
          if (tries < 2 && retryable(/** @type {CaughtError} */ (err))) continue;
          piece.error = /** @type {CaughtError} */ (err)?.message || String(err);
          piece.code = /** @type {CaughtError} */ (err)?.code;
          piece.exitCode = /** @type {CaughtError} */ (err)?.exitCode;
          firstError = firstError || err;
          break;
        }
      }
      // Only a worker that keeps dying stops the run, counted once per group.
      if (piece.ok || !retryable(piece)) {
        consecutiveFailures = 0;
        lastFailedGroup = null;
      } else if (piece.group !== lastFailedGroup) {
        consecutiveFailures++;
        lastFailedGroup = piece.group;
      }
    }
    return true;
  }

  const STALE = { text: "", partial: false, stale: true, pieces };
  if (!(await decodePass(pieces))) return STALE;
  // Recovery pass: a piece lost to a worker that died or wedged — even after
  // its own retry — or skipped once the failure budget ran out, gets one more
  // go. By now the worker that failed it is gone (the host re-forks on an
  // exit and retires one that timed out), so this pass runs on a fresh
  // process, and a crash that was one bad moment no longer costs the words.
  // A worker that keeps dying stops this pass the same way it stopped the
  // first. Errors the worker replied with would only repeat, so they stay.
  const missed = recover ? pieces.filter((p) => p.skipped || (!p.ok && retryable(p))) : [];
  if (missed.length) {
    log?.warn(`STT decode: ${missed.length} piece(s) missing after the first pass; trying them again`);
    for (const p of missed) {
      for (const key of /** @type {const} */ (["skipped", "error", "code", "exitCode"])) delete p[key];
    }
    if (!(await decodePass(missed))) return STALE;
  }

  const owners = salvageOwners(pieces, plan.chunks);
  let parts = assemble(pieces, owners);
  if (!parts.length && pieces.some((p) => p.unconfirmed)) {
    // Speech heard and no text anywhere: that is not an empty dictation.
    for (const p of pieces.filter((q) => q.unconfirmed)) {
      Object.assign(p, { ok: false, code: "EMPTY_SPEECH", error: "speech decoded to no text" });
    }
    firstError = firstError || emptySpeechError();
    parts = assemble(pieces, owners);
  }
  const partial = pieces.some((p, i) => !p.ok || (p.unconfirmed && !owners[i]));
  const recovered = partial && !parts.length ? [salvageText] : parts;
  // One join over the whole take, so the rule for a capital at a join sees
  // every other place the word is written.
  const text = joinAll([prefixText, ...recovered], { terms });
  if (partial && !text) throw firstError;
  return { text, partial, pieces };
}

// Longest audio one remote STT request carries (#427 M5). 16 kHz mono PCM16
// is 1.92 MB a minute, so 5 minutes is about 9.6 MB: well under the 25 MB
// upload limit of OpenAI and Groq, where a whole long take used to fail with
// HTTP 413 every time. A take within it is still one request.
const REMOTE_MAX_SECONDS = 300;
// How far before the cap the cut looks for the quietest moment, so it lands
// in a pause between sentences rather than inside a word.
const REMOTE_LOOKBACK_SEC = 30;
// The shortest last piece sent on its own (see transcribeRemote).
const REMOTE_MIN_PIECE_SEC = 2;

/**
 * Remote STT for a whole take: one request when it fits REMOTE_MAX_SECONDS,
 * otherwise pieces of at most that (the last one up to REMOTE_MIN_PIECE_SEC
 * more, rather than a sliver on its own), cut at the quietest moment before each
 * cap (util/split-silence.js, as the built-in decode's backstop cuts), sent
 * one after another and joined in order.
 *
 * Unlike transcribeChunked, every piece goes as recorded — no noise gate, no
 * squeezed pauses, no padded re-send: each is a request the provider bills,
 * and none of that is the provider's model's problem. And a piece that fails
 * fails the take, as one request did, so it is held for Retry with its audio
 * rather than delivered with a hole. `runTranscribe` owns retrying one piece
 * (util/retry.js), so a retry never re-sends the pieces already done.
 *
 * @param {Buffer} wav mono PCM16
 * @param {object} deps
 * @param {(wav: Buffer) => Promise<string>} deps.runTranscribe one request
 * @param {number} [deps.maxSec]
 * @param {() => boolean} [deps.stale] true once the session was cancelled
 * @returns {Promise<{text: string, partial: false, stale?: true}>}
 */
async function transcribeRemote(wav, { runTranscribe, maxSec = REMOTE_MAX_SECONDS, stale = () => false }) {
  /** @type {(piece: Buffer) => Promise<string>} */
  const send = async (piece) => ((await runTranscribe(piece)) || "").trim();
  /** @type {ReturnType<typeof wavPcm16> | null} */
  let take = null;
  if (wavDurationSec(wav) > maxSec) {
    try {
      take = wavPcm16(wav);
    } catch {
      // Not a WAV this can cut: the service gets it whole, as before.
    }
  }
  if (take?.channels !== 1) return { text: await send(wav), partial: false };
  const cuts = splitPoints(take.pcm, take.sampleRate, {
    maxSec,
    minPauseSec: Infinity, // only the cap cuts: as few requests as it takes
    quietRms: QUIET_RMS * PCM16_SCALE,
    lookbackSec: REMOTE_LOOKBACK_SEC,
  });
  // A cut can land right at the cap, leaving a sliver after it — often the
  // quiet before the user stopped. Sent alone, that is a clip some services
  // refuse as too short (failing the take the same way on every retry) or
  // hear a word in. It rides with the piece before instead: the cap is far
  // enough under the services' limits to take REMOTE_MIN_PIECE_SEC more.
  if (cuts.length && take.frameCount - /** @type {number} */ (cuts.at(-1)) < REMOTE_MIN_PIECE_SEC * take.sampleRate)
    cuts.pop();
  if (!cuts.length) return { text: await send(wav), partial: false };
  const edges = [0, ...cuts, take.frameCount];
  const texts = [];
  for (let i = 1; i < edges.length; i++) {
    if (stale()) return { text: "", partial: false, stale: true };
    texts.push(await send(wavSlice(wav, edges[i - 1], edges[i])));
  }
  return { text: joinAll(texts), partial: false };
}

module.exports = { transcribeChunked, transcribeRemote, MAX_DECODE_SECONDS, REMOTE_MAX_SECONDS, EVERY_PAUSE };
