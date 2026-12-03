// The noise gate in main/chunked-decode.js on real speech: pieces and takes
// that hold words a user said quietly must reach the decoder, and dead air or
// steady room noise must not.
//
// Fixtures (test/fixtures/speech-gate/, 16 kHz mono PCM16) are FLEURS en_us
// test utterances (CC BY 4.0), attenuated as a quiet mic records them. Each was
// dropped before this test existed, and Parakeet TDT 0.6B v3 reads each one:
//   tail-cheese-tuna-20db.wav       -20 dB            "Cheese, tuna fish, etc."
//   tail-empowered-20db-fan.wav     -20 dB + fan 0.005 "an empowered environment."
//   tail-multiple-times-30db.wav    -30 dB            "Multiple times."
//   take-fellow-wrestlers-40db.wav  -40 dB, whole take "Fellow wrestlers also paid tribute to Luna."
// The tail-* clips are the last piece of a two-piece take, as the gate saw it.

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const { transcribeChunked } = require("../main/chunked-decode");
const { encodeWav, wavPcm16 } = require("../main/util/wav");
const { steadyBackground } = require("../renderer/speech-probe");

const SR = 16000;
const fixture = (name) => wavPcm16(fs.readFileSync(path.join(__dirname, "fixtures/speech-gate", name))).pcm;

const LEAD_SEC = 3;

// A take of LEAD_SEC of loud speech-like sound followed by `tail`.
function afterSpeech(tail) {
  const out = new Int16Array(LEAD_SEC * SR + tail.length);
  for (let i = 0; i < LEAD_SEC * SR; i++) out[i] = Math.round(6000 * Math.sin((2 * Math.PI * 180 * i) / SR));
  out.set(tail, LEAD_SEC * SR);
  return encodeWav(out, SR);
}

// Decode with a fake worker. `cutAt` (seconds) adds a cut there — a committed
// live-preview chunk's edge is one — so the piece after it is exactly the
// fixture, as the gate saw it in the original take.
async function decodeAll(wav, cutAt) {
  let decodes = 0;
  const salvageChunks = cutAt ? [{ from: cutAt * SR, to: (wav.length - 44) / 2, text: "salvage" }] : [];
  const r = await transcribeChunked(wav, {
    salvageChunks,
    runTranscribe: async () => {
      decodes++;
      return `w${decodes}`;
    },
  });
  return { r, decodes, gated: r.pieces.filter((p) => p.noise) };
}

// Seeded room noise at a target RMS, in the shapes a steady room makes.
function roomNoise(seconds, kind, level, seed = 1) {
  const n = Math.round(seconds * SR);
  const f = new Float64Array(n);
  let s = seed;
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let br = 0;
  for (let i = 0; i < n; i++) {
    s = (s * 1103515245 + 12345) >>> 0;
    const w = (s / 2 ** 32) * 2 - 1;
    if (kind === "white") f[i] = w;
    else if (kind === "hum")
      f[i] = Math.sin((2 * Math.PI * 50 * i) / SR) + 0.5 * Math.sin((2 * Math.PI * 150 * i) / SR);
    else if (kind === "brown") f[i] = br = (br + 0.02 * w) / 1.02;
    else {
      b0 = 0.99765 * b0 + w * 0.099046;
      b1 = 0.963 * b1 + w * 0.2965164;
      b2 = 0.57 * b2 + w * 1.0526913;
      f[i] = b0 + b1 + b2 + w * 0.1848;
      // A fan: pink noise beating ±20 % at 0.5 Hz.
      if (kind === "fan") f[i] *= 1 + 0.2 * Math.sin((2 * Math.PI * 0.5 * i) / SR);
    }
  }
  let sum = 0;
  for (const x of f) sum += x * x;
  const scale = (level / Math.sqrt(sum / n)) * 32767;
  return Int16Array.from(f, (x) => Math.round(x * scale));
}

for (const name of ["tail-cheese-tuna-20db.wav", "tail-empowered-20db-fan.wav", "tail-multiple-times-30db.wav"]) {
  test(`speech gate: the quiet end of a dictation is decoded (${name})`, async () => {
    // The take's last words, quieter than its start, never clear the silence
    // level; the per-piece gate used to drop them as noise.
    const { r, decodes, gated } = await decodeAll(afterSpeech(fixture(name)), LEAD_SEC);
    assert.ok(r.pieces.length > 1, "a multi-piece take");
    // Each clip opens in the pause it was cut in; a sliver of that pause cut
    // off on its own may be gated, the words after it may not.
    const words = (LEAD_SEC + 0.5) * SR;
    assert.deepStrictEqual(
      gated.filter((p) => p.toFrame > words),
      [],
      "no piece holding the words was gated"
    );
    assert.strictEqual(decodes, r.pieces.length - gated.length);
  });
}

test("speech gate: a whole take of quiet speech under the silence level is decoded", async () => {
  // -40 dB: its loudest windows sit under 2x the old silence level, which
  // the whole-take gate read as steady background.
  const { r, decodes } = await decodeAll(encodeWav(fixture("take-fellow-wrestlers-40db.wav"), SR));
  assert.strictEqual(r.pieces.length, 1);
  assert.strictEqual(decodes, 1);
});

const NOISE = [
  ["digital silence", () => new Int16Array(3 * SR)],
  ["dither", () => roomNoise(3, "white", 0.0003)],
  ...["white", "pink", "brown", "hum", "fan"].flatMap((kind) =>
    [0.001, 0.003, 0.008].map((level) => [`${kind} noise at ${level}`, () => roomNoise(4, kind, level)])
  ),
  [
    "room tone with a key click",
    () => {
      const s = roomNoise(3, "white", 0.002);
      for (let i = 0; i < 100; i++) s[SR + i] += Math.round(13000 * (1 - i / 100) * (i % 2 ? 1 : -1));
      return s;
    },
  ],
];

for (const [name, make] of NOISE) {
  test(`speech gate: ${name} after speech is gated, not decoded`, async () => {
    const { r, gated } = await decodeAll(afterSpeech(make()), LEAD_SEC);
    assert.ok(r.pieces.length > 1, "a multi-piece take");
    assert.strictEqual(gated.length, 1, `gated ${gated.length} of ${r.pieces.length}`);
    assert.strictEqual(gated[0].toFrame, r.pieces.at(-1).toFrame, "the noise tail was the gated piece");
  });
  test(`speech gate: a whole take of ${name} is never decoded`, async () => {
    const { decodes } = await decodeAll(encodeWav(make(), SR));
    assert.strictEqual(decodes, 0);
  });
}

test("speech gate: steady hiss after a stretch of digital silence is still background", () => {
  // A mic that starts with zeros, then its own hiss: the zeros are not the
  // room's floor, so they don't make the hiss look like it moves.
  const s = new Float32Array(3 * SR);
  const hiss = roomNoise(2, "white", 0.002);
  for (let i = 0; i < hiss.length; i++) s[SR + i] = hiss[i] / 32768;
  assert.strictEqual(steadyBackground(s, SR), true);
});
