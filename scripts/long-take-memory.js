// Measure what a long take costs the main process (#427 M7): memory held
// while its pieces are decoded, how long the stop→first-piece planning blocks
// the event loop, and what keeping it in the encrypted audio store costs. No
// model and no Electron: the decoder is a stub, the take is synthetic
// (bursts of "speech" between pauses, so the planner cuts as it would).
//
//   node --expose-gc scripts/long-take-memory.js [--minutes 60] [--mode decode|remote|seal]
//
// Each mode should run in its own process (maxRSS is a process-lifetime peak):
//   for m in decode remote seal; do node --expose-gc scripts/long-take-memory.js --mode $m; done
//
// decode  main/chunked-decode.js transcribeChunked, the built-in engine's path
// remote  main/chunked-decode.js transcribeRemote, the remote engine's path
//         (skipped when this build has none)
// seal    main/audio-store.js save(), a retained recording
//
// Reported: `liveExtraMB`, the largest ArrayBuffer memory alive (after a
// forced GC) beyond the take's own WAV while pieces are decoded; `planMs`,
// the synchronous stretch from the call to the first piece; `maxRssMB`, the
// process peak; `wavMB`, the take itself.

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { encodeWav, SAMPLE_RATE } = require("../main/util/wav");

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const minutes = Number(arg("minutes", 60));
const mode = arg("mode", "decode");
const MB = 1024 * 1024;
const mb = (n) => Math.round((n / MB) * 10) / 10;
const gc = global.gc || (() => {});

// Deterministic speech-like take: 2-8 s bursts of syllable-modulated noise
// with 0.3-1.5 s of near-silence between them, written straight into the
// WAV's own data (an ArrayBuffer, like the overlay's) — a separate sample
// array would set the process's peak RSS before anything is measured.
function syntheticTake(seconds, seed = 1) {
  let s = seed;
  const rand = () => {
    s = (s * 1103515245 + 12345) >>> 0;
    return s / 2 ** 32;
  };
  const frames = Math.round(seconds * SAMPLE_RATE);
  const wav = Buffer.from(new ArrayBuffer(44 + frames * 2));
  encodeWav(new Int16Array(0), SAMPLE_RATE).copy(wav, 0, 0, 44);
  wav.writeUInt32LE(36 + frames * 2, 4);
  wav.writeUInt32LE(frames * 2, 40);
  const pcm = new Int16Array(wav.buffer, 44, frames);
  let i = 0;
  while (i < pcm.length) {
    const burst = Math.round((2 + rand() * 6) * SAMPLE_RATE);
    for (let k = 0; k < burst && i < pcm.length; k++, i++) {
      const env = 0.5 + 0.5 * Math.sin((2 * Math.PI * 4 * k) / SAMPLE_RATE);
      pcm[i] = Math.round((rand() * 2 - 1) * 0.25 * env * 32767);
    }
    const pause = Math.round((0.3 + rand() * 1.2) * SAMPLE_RATE);
    for (let k = 0; k < pause && i < pcm.length; k++, i++) pcm[i] = Math.round((rand() * 2 - 1) * 0.002 * 32767);
  }
  return wav;
}

async function measureDecode(_wav, run) {
  gc();
  const base = process.memoryUsage().arrayBuffers;
  let peak = 0;
  let calls = 0;
  let firstAt = null;
  const startedAt = performance.now();
  const runTranscribe = async (_piece) => {
    if (firstAt === null) firstAt = performance.now();
    calls++;
    gc();
    peak = Math.max(peak, process.memoryUsage().arrayBuffers - base);
    await new Promise((r) => setImmediate(r));
    return "word";
  };
  const result = await run(runTranscribe);
  return {
    pieces: calls,
    partial: !!result.partial,
    planMs: Math.round(firstAt - startedAt),
    totalMs: Math.round(performance.now() - startedAt),
    liveExtraMB: mb(peak),
  };
}

function fakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptString: (s) => Buffer.from(s, "utf8"),
    decryptString: (b) => b.toString("utf8"),
  };
}

async function main() {
  const wav = syntheticTake(minutes * 60);
  gc();
  const rssBefore = process.resourceUsage().maxRSS * 1024;
  let out;
  if (mode === "decode") {
    const { transcribeChunked } = require("../main/chunked-decode");
    out = await measureDecode(wav, (runTranscribe) => transcribeChunked(wav, { runTranscribe }));
  } else if (mode === "remote") {
    const cd = require("../main/chunked-decode");
    if (!cd.transcribeRemote) {
      out = { skipped: "no transcribeRemote in this build (one upload of the whole take)" };
    } else {
      out = await measureDecode(wav, (runTranscribe) => cd.transcribeRemote(wav, { runTranscribe }));
    }
  } else if (mode === "seal") {
    const { createAudioStore } = require("../main/audio-store");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "earheart-long-take-"));
    try {
      const store = createAudioStore({
        dir: () => path.join(root, "audio"),
        safeStorage: fakeSafeStorage,
        platform: "linux",
        log: { warn() {} },
      });
      const id = crypto.randomUUID().replaceAll("-", "");
      const startedAt = performance.now();
      const res = store.save(id, wav, { limits: { maxAgeDays: 30, maxMegabytes: 4096 } });
      out = { ok: res.ok, error: res.error, saveMs: Math.round(performance.now() - startedAt) };
      out.saveRssGrowthMB = mb(process.resourceUsage().maxRSS * 1024 - rssBefore);
      const readAt = performance.now();
      const back = store.read(id);
      out.readMs = Math.round(performance.now() - readAt);
      out.roundTrip = back.ok && Buffer.compare(back.wav, wav) === 0;
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  } else {
    throw new Error(`unknown --mode ${mode}`);
  }
  const maxRss = process.resourceUsage().maxRSS * 1024;
  console.log(
    JSON.stringify({
      mode,
      minutes,
      wavMB: mb(wav.length),
      ...out,
      maxRssMB: mb(maxRss),
      rssGrowthMB: mb(maxRss - rssBefore),
    })
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
