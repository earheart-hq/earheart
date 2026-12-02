// Measure short takes (3-20 s, at most MAX_DECODE_SECONDS) decoded whole
// against decoded in pause-cut pieces, with the real model and real audio. The
// evidence behind "Short takes: one decode or pieces" in
// docs/long-recordings.md.
//
//   xvfb-run -a npx electron scripts/eval-short-takes.js --no-sandbox \
//     --cache-dir <dir> --model-dir <dir> --out <file.json> [--take <wav>=<reference>]…
//
// --cache-dir is the scripts/eval-stt.js cache: only its FLEURS corpus is read
// (corpus/fleurs-en_us-test, with the extracted pcm16/ clips). --model-dir is
// an installed parakeet-tdt-0.6b-v3-int8 (or --model <id> with its files).
// --take adds a recording of your own with its reference text. Nothing is
// written to the repo.
//
// Takes, all at most 20 s, built from distinct FLEURS sentences:
//   single     one sentence, dictation-shaped (scripts/eval-long-decode.js
//              dictationRecording: hesitations inside it, hotkey clicks at the
//              ends, room tone under all of it)
//   dictation  two or three sentences, dictation-shaped (also gaps of
//              0.8-2.5 s between them holding breaths and clicks)
//   read       two or three sentences 300 ms apart, nothing else: the shape
//              that made one decode drop a sentence (#168)
//
// Modes, each through main/chunked-decode.js over a real engine worker:
//   whole      one decode of the whole take as recorded (no pause cuts; the
//              noise gate still applies)
//   merged     one decode of the whole take with its long pauses shortened
//              to 0.5 s, as a merged piece is (every stretch joins its
//              neighbour while the take fits the cap)
//   pieces     the app's final pass without a live-preview snapshot: cut at
//              the pauses
//   live       the app's final pass with the live preview on (the default):
//              committed chunks simulated as the overlay commits them
//              (--chunk-seconds, default 10, ticks every 1.2 s), each decoded
//              in pieces, then the tail; joined (a broken snapshot: the whole
//              take in pieces with the chunks as salvage, as the app does)
//   salvage    the same chunks, but the snapshot treated as broken, so the
//              whole take is decoded in pieces with the chunks as salvage —
//              the path the reporting user's take went down
//   hybrid     transcribeChunked's wholeTake: pieces and one whole decode,
//              the whole kept unless the pieces hold far more words
//   hybrid-live  the same chunks as salvage, the whole take decoded with
//              wholeTake: the final pass for a take within the cap
//
// Per mode: WER and word retention (hypothesis words / reference words, both
// normalised as scripts/stt-eval.js scores), mid-sentence capitals the
// reference doesn't have (a join's "this Huge PR"), failed or empty pieces and
// partial results, and the worker's decode time against the audio.

const fs = require("node:fs");
const path = require("node:path");

const e = require("./stt-eval");
const registry = require("../main/engines/registry");
const { dictationRecording } = require("./eval-long-decode");
const { encodeWav, wavPcm16, wavSlice, SAMPLE_RATE } = require("../main/util/wav");
// The decode under test: this checkout's, or --code <dir>'s (another
// checkout's main/ and renderer/, to measure the code before a change on
// the same takes and worker).
let transcribeChunked = null;
let joinText = null;
function loadCode(dir) {
  const root = dir ? path.resolve(dir) : path.join(__dirname, "..");
  ({ transcribeChunked } = require(path.join(root, "main", "chunked-decode")));
  ({ joinText } = require(path.join(root, "main", "util", "join-text")));
}
const MAX_DECODE_SECONDS = 20;
const { quietestOffset } = require("../renderer/chunk-boundary");

const MODES = ["whole", "merged", "pieces", "hybrid", "live", "salvage", "hybrid-live"];

/* ---------------- pure helpers ---------------- */

function parseArgs(argv) {
  const opts = {
    model: registry.DEFAULT_STT_MODEL,
    modes: MODES,
    singles: 40,
    multis: 40,
    chunkSeconds: 10,
    takes: [],
    seed: 1,
  };
  for (let i = 0; i < argv.length; i++) {
    const [arg, inline] = argv[i].startsWith("--") && argv[i].includes("=") ? argv[i].split(/=(.*)/s) : [argv[i]];
    const next = () => {
      const v = inline !== undefined ? inline : argv[++i];
      if (v === undefined) throw new Error(`${arg} needs a value`);
      return v;
    };
    switch (arg) {
      case "--cache-dir":
        opts.cacheDir = next();
        break;
      case "--model-dir":
        opts.modelDir = next();
        break;
      case "--model":
        opts.model = next();
        break;
      case "--out":
        opts.out = next();
        break;
      case "--modes":
        opts.modes = next().split(",").filter(Boolean);
        break;
      case "--singles":
        opts.singles = Number(next());
        break;
      case "--multis":
        opts.multis = Number(next());
        break;
      case "--chunk-seconds":
        opts.chunkSeconds = Number(next());
        break;
      case "--code":
        opts.code = next();
        break;
      case "--seed":
        opts.seed = Number(next());
        break;
      case "--take": {
        const v = next();
        const eq = v.indexOf("=");
        if (eq < 1) throw new Error("--take needs <wav>=<reference text>");
        opts.takes.push({ file: v.slice(0, eq), ref: v.slice(eq + 1) });
        break;
      }
      default:
        if (!arg.startsWith("--no-sandbox") && !arg.startsWith("--enable-") && !arg.startsWith("--disable-"))
          throw new Error(`unknown argument: ${argv[i]}`);
    }
  }
  for (const m of opts.modes) if (!MODES.includes(m)) throw new Error(`unknown mode ${m}`);
  return opts;
}

// Mid-sentence capitals in `hyp` that `ref` writes in lower case: a word with
// a capital first letter and the rest lower case, after a word that doesn't end
// a sentence, whose lower-case form the reference uses and whose capitalised
// form it never does. "I" and its contractions are always capitalised.
function strayCapitals(ref, hyp) {
  const refWords = String(ref).split(/\s+/).filter(Boolean);
  const bare = (w) => w.replace(/^[^\p{L}]+|[^\p{L}']+$/gu, "");
  const lower = new Set(refWords.map(bare).filter((w) => w && w === w.toLowerCase()));
  const capital = new Set(refWords.map(bare).filter((w) => w && w !== w.toLowerCase()));
  const words = String(hyp).split(/\s+/).filter(Boolean);
  const out = [];
  for (let i = 1; i < words.length; i++) {
    if (/[.?!…:;]["'”’)\]]*$/u.test(words[i - 1])) continue;
    const w = bare(words[i]);
    if (!/^\p{Lu}\p{Ll}+$/u.test(w) || /^I'/u.test(w)) continue;
    if (lower.has(w.toLowerCase()) && !capital.has(w)) out.push(`${bare(words[i - 1])} ${w}`);
  }
  return out;
}

function score(ref, hyp) {
  const r = e.normalise(ref);
  const h = e.normalise(hyp || "");
  const counts = e.editCounts(r, h);
  return { refWords: r.length, hypWords: h.length, counts };
}

// Where the overlay commits live-preview chunks over `pcm` (renderer/overlay.js
// sendPartial): on a tick once the chunk holds chunkSeconds and the trailing
// 0.3 s is below the silence level; at twice that, forced at the quietest
// 0.3 s window of the last 3 s. Returns [from, to) frame ranges.
function liveChunks(pcm, { chunkSeconds, intervalMs = 1200 }) {
  const chunk = chunkSeconds * SAMPLE_RATE;
  const win = Math.floor(0.3 * SAMPLE_RATE);
  const tick = Math.round((intervalMs / 1000) * SAMPLE_RATE);
  const out = [];
  let from = 0;
  for (let total = tick; total <= pcm.length; total += tick) {
    const live = total - from;
    let sum = 0;
    for (let i = Math.max(0, total - win); i < total; i++) sum += (pcm[i] / 32768) ** 2;
    const paused = live >= chunk && Math.sqrt(sum / win) < 0.012;
    const forced = !paused && live >= chunk * 2;
    if (!paused && !forced) continue;
    let boundary = total;
    if (forced) {
      const searchFrom = Math.max(from + chunk, total - 3 * SAMPLE_RATE);
      const floats = Float32Array.from(pcm.subarray(searchFrom, total), (x) => x / 32768);
      boundary = searchFrom + quietestOffset(floats, win, Math.floor(0.05 * SAMPLE_RATE));
    }
    out.push([from, boundary]);
    from = boundary;
  }
  return out;
}

function summarise(rows) {
  const by = {};
  for (const r of rows) {
    const key = `${r.mode}|${r.shape}`;
    const all = `${r.mode}|all`;
    for (const k of [key, all]) {
      by[k] ??= {
        mode: r.mode,
        shape: k.split("|")[1],
        takes: 0,
        counts: [],
        ref: 0,
        hyp: 0,
        caps: 0,
        failed: 0,
        partial: 0,
        audioSec: 0,
        decodeMs: 0,
        worse: 0,
      };
      const s = by[k];
      s.takes++;
      s.counts.push(r.counts);
      s.ref += r.refWords;
      s.hyp += r.hypWords;
      s.caps += r.strayCapitals.length;
      s.failed += r.failedPieces + r.emptyPieces;
      s.partial += r.partial ? 1 : 0;
      s.audioSec += r.audioSec;
      s.decodeMs += r.decodeMs;
    }
  }
  return Object.values(by).map((s) => ({
    mode: s.mode,
    shape: s.shape,
    takes: s.takes,
    wer: e.corpusWer(s.counts),
    retention: s.ref ? s.hyp / s.ref : 0,
    strayCapitals: s.caps,
    failedOrEmptyPieces: s.failed,
    partial: s.partial,
    rtf: s.audioSec ? s.decodeMs / 1000 / s.audioSec : 0,
  }));
}

function markdown(summary) {
  const lines = [
    "| shape | mode | takes | WER | retention | stray capitals | failed/empty pieces | partial | decode RTF |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  const order = ["single", "dictation", "read", "take", "all"];
  const sorted = [...summary].sort(
    (a, b) => order.indexOf(a.shape) - order.indexOf(b.shape) || MODES.indexOf(a.mode) - MODES.indexOf(b.mode)
  );
  for (const s of sorted)
    lines.push(
      `| ${s.shape} | ${s.mode} | ${s.takes} | ${(s.wer * 100).toFixed(2)} % | ${s.retention.toFixed(3)} | ${s.strayCapitals} | ${s.failedOrEmptyPieces} | ${s.partial} | ${s.rtf.toFixed(3)} |`
    );
  return lines.join("\n");
}

/* ---------------- takes ---------------- */

function buildTakes(rows, clip, opts) {
  const maxFrames = MAX_DECODE_SECONDS * SAMPLE_RATE;
  const seen = new Set();
  const distinct = rows.filter((r) => !seen.has(r.sentenceId) && seen.add(r.sentenceId));
  const takes = [];
  // Singles: every other distinct sentence of 3-17 s, so hesitations and clicks
  // keep the take within 20 s.
  let seed = opts.seed;
  const singles = distinct.filter(
    (r, i) => i % 2 === 0 && r.numSamples >= 3 * SAMPLE_RATE && r.numSamples <= 17 * SAMPLE_RATE
  );
  for (const r of singles) {
    if (takes.length >= opts.singles) break;
    const pcm = dictationRecording([clip(r)], seed++);
    if (pcm.length <= maxFrames) takes.push({ shape: "single", id: r.file, ref: r.raw, pcm });
  }
  // Multis: clips in tsv order, one speaker gender, distinct sentences, each
  // clip used once, kept when the take fits 20 s: pairs of clips of at most
  // 8 s, then threes of clips of at most 5.5 s (longer threes never fit).
  const used = new Set();
  const groups = (size, maxSec, count) => {
    const pool = rows.filter((r) => r.numSamples <= maxSec * SAMPLE_RATE);
    let made = 0;
    for (let i = 0; i < pool.length && made < count; i++) {
      if (used.has(pool[i].file)) continue;
      const group = [pool[i]];
      for (let j = i + 1; j < pool.length && group.length < size; j++) {
        const r = pool[j];
        if (used.has(r.file) || r.gender !== pool[i].gender || group.some((g) => g.sentenceId === r.sentenceId))
          continue;
        group.push(r);
      }
      if (group.length < size) continue;
      const clips = group.map(clip);
      const dict = dictationRecording(clips, seed);
      const read = e.concatPcm16(clips, Math.round(0.3 * SAMPLE_RATE));
      if (dict.length > maxFrames || read.length > maxFrames) continue;
      seed++;
      const ref = group.map((r) => r.raw).join(" ");
      const id = group.map((r) => r.file).join("+");
      takes.push({ shape: "dictation", id, ref, pcm: dict });
      takes.push({ shape: "read", id, ref, pcm: read });
      for (const r of group) used.add(r.file);
      made++;
    }
  };
  groups(3, 5.5, Math.floor(opts.multis / 3));
  groups(2, 8, opts.multis - Math.floor(opts.multis / 3));
  for (const t of opts.takes) {
    const { pcm } = wavPcm16(fs.readFileSync(t.file));
    takes.push({ shape: "take", id: path.basename(t.file), ref: t.ref, pcm });
  }
  return takes;
}

/* ---------------- measurement (Electron) ---------------- */

const log = (...args) => console.error("[eval-short-takes]", ...args);

function createWorker(model, dir) {
  const { createHost } = require("../main/engines/host");
  const host = createHost({ serviceName: "earheart-short-takes" });
  let loaded = false;
  host.onExit(() => {
    loaded = false;
  });
  return {
    async transcribe(wav, { onDecodeMs } = {}) {
      if (!loaded) {
        await host.request("load-stt", { dir, sherpa: model.sherpa, modelId: model.id }, { timeoutMs: 600000 });
        loaded = true;
      }
      const ab = wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength);
      const reply = await host.request("transcribe", { wav: ab }, { timeoutMs: 180000 });
      if (onDecodeMs && Number.isFinite(reply?.decodeMs)) onDecodeMs(reply.decodeMs);
      return (reply?.text || "").trim();
    },
    restart: () => host.stop(),
    stop: () => host.stop(),
  };
}

async function measure(mode, take, worker, opts) {
  const wav = encodeWav(take.pcm);
  let decodeMs = 0;
  const runTranscribe = (piece, o) =>
    worker.transcribe(piece, {
      onDecodeMs: (ms) => {
        decodeMs += ms;
        o?.onDecodeMs?.(ms);
      },
    });
  const base = { runTranscribe, restartStt: worker.restart, log: { warn: () => {} } };
  const pieces = [];
  let text = "";
  let partial = false;
  let chose = null;
  if (mode === "whole" || mode === "merged" || mode === "pieces" || mode === "hybrid") {
    const r = await transcribeChunked(wav, {
      ...base,
      ...(mode === "hybrid" ? { wholeTake: true } : {}),
      ...(mode === "whole" ? { minPauseSec: Number.POSITIVE_INFINITY } : {}),
      ...(mode === "merged" ? { minUtteranceSec: Number.POSITIVE_INFINITY } : {}),
    });
    ({ text, partial } = r);
    chose = r.chose || null;
    pieces.push(...r.pieces);
  } else {
    // The overlay's committed chunks, each decoded as transcribeLive does.
    // Only the final pass's pieces are counted below: a chunk's audio is
    // decoded again there.
    const chunks = [];
    let broken = false;
    for (const [from, to] of liveChunks(take.pcm, opts)) {
      const r = await transcribeChunked(wavSlice(wav, from, to), { ...base, recover: false });
      if (r.partial || !r.text) broken = true;
      if (r.text) chunks.push({ from, to, text: r.text });
    }
    const decoded = chunks.length ? chunks.at(-1).to : 0;
    if (mode === "live" && !broken && decoded > 0) {
      const committed = chunks.reduce((t, c) => joinText(t, c.text), "");
      if (take.pcm.length - decoded < 0.05 * SAMPLE_RATE) text = committed;
      else {
        const r = await transcribeChunked(wavSlice(wav, decoded, take.pcm.length), { ...base, prefixText: committed });
        ({ text, partial } = r);
        pieces.push(...r.pieces);
      }
    } else {
      const salvageText = chunks.map((c) => c.text).join(" ");
      const r = await transcribeChunked(wav, {
        ...base,
        salvageChunks: chunks,
        salvageText,
        ...(mode === "hybrid-live" ? { wholeTake: true } : {}),
      });
      ({ text, partial } = r);
      chose = r.chose || null;
      pieces.push(...r.pieces);
    }
  }
  const s = score(take.ref, text);
  return {
    mode,
    shape: take.shape,
    id: take.id,
    audioSec: take.pcm.length / SAMPLE_RATE,
    ref: take.ref,
    text,
    partial,
    chose,
    ...s,
    wer: s.refWords ? s.counts.errors / s.refWords : 0,
    strayCapitals: strayCapitals(take.ref, text),
    pieces: pieces.length,
    failedPieces: pieces.filter((p) => !p.ok).length,
    emptyPieces: pieces.filter((p) => p.ok && p.unconfirmed).length,
    decodeMs,
  };
}

async function run(opts) {
  const { app } = require("electron");
  await app.whenReady();
  const model = registry.getModel("stt", opts.model);
  if (!model) throw new Error(`unknown STT model ${opts.model}`);
  const corpusDir = path.join(path.resolve(opts.cacheDir), "corpus", "fleurs-en_us-test");
  const rows = e.parseFleursTsv(fs.readFileSync(path.join(corpusDir, "test.tsv"), "utf8"));
  const clip = (r) => wavPcm16(fs.readFileSync(path.join(corpusDir, "pcm16", r.file))).pcm;
  loadCode(opts.code);
  const takes = buildTakes(rows, clip, opts);
  log(`${takes.length} takes, modes ${opts.modes.join(",")}`);
  const worker = createWorker(model, path.resolve(opts.modelDir));
  const result = {
    model: model.id,
    electron: process.versions.electron,
    at: new Date().toISOString(),
    options: opts,
    rows: [],
  };
  try {
    for (const [i, take] of takes.entries()) {
      for (const mode of opts.modes) {
        const row = await measure(mode, take, worker, opts);
        result.rows.push(row);
        if (row.counts.errors || row.strayCapitals.length || row.partial)
          log(
            `${i} ${take.shape} ${mode}: WER ${(row.wer * 100).toFixed(1)}% ${row.strayCapitals.join(", ")} ${JSON.stringify(row.text)}`
          );
      }
    }
  } finally {
    worker.stop();
  }
  result.summary = summarise(result.rows);
  fs.writeFileSync(path.resolve(opts.out), `${JSON.stringify(result, null, 1)}\n`);
  process.stdout.write(`${markdown(result.summary)}\n`);
  return 0;
}

const isEntry =
  require.main === module ||
  (!!process.versions.electron && !!process.argv[1] && path.resolve(process.argv[1]) === __filename);
if (isEntry) {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.cacheDir || !opts.modelDir || !opts.out) {
    console.error("--cache-dir, --model-dir and --out are required");
    require("electron").app.exit(2);
  } else {
    run(opts).then(
      (code) => require("electron").app.exit(code),
      (err) => {
        log("failed:", err?.stack || err);
        require("electron").app.exit(1);
      }
    );
  }
}

module.exports = { parseArgs, strayCapitals, liveChunks, summarise, markdown, buildTakes };
