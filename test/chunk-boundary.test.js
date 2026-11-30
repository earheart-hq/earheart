// Tests for the forced chunk boundary chooser. Pure arithmetic over a sample
// buffer (no DOM), so the renderer's decision about where to cut through
// uninterrupted speech can be exercised directly.

const { test } = require("node:test");
const assert = require("node:assert");

const { quietestOffset } = require("../renderer/chunk-boundary");

const SAMPLE_RATE = 16000;
const WINDOW = Math.floor(0.3 * SAMPLE_RATE);
const HOP = Math.floor(0.05 * SAMPLE_RATE);

// A speech-ish region: loud everywhere except the gaps, which are near silent.
// `gaps` are [startSec, endSec] pairs inside a `seconds`-long buffer.
function region(seconds, gaps = []) {
  const samples = new Float32Array(Math.floor(seconds * SAMPLE_RATE));
  for (let i = 0; i < samples.length; i++) samples[i] = i % 2 ? 0.25 : -0.25;
  for (const [from, to] of gaps) {
    const a = Math.floor(from * SAMPLE_RATE);
    const b = Math.floor(to * SAMPLE_RATE);
    for (let i = a; i < b; i++) samples[i] = 0;
  }
  return samples;
}

const atSec = (offset) => offset / SAMPLE_RATE;

test("a forced boundary lands in the gap between words, not on the last sample", () => {
  // Three seconds of speech with a half-second breath at 1.5s.
  const offset = quietestOffset(region(3, [[1.5, 2.0]]), WINDOW, HOP);
  assert.ok(
    atSec(offset) > 1.5 && atSec(offset) <= 2.0,
    `expected a cut inside the 1.5-2.0s gap, got ${atSec(offset)}s`
  );
});

test("the latest of several equally quiet gaps wins", () => {
  // Cutting as late as possible keeps the audio handed to the next chunk small.
  const offset = quietestOffset(region(3, [[0.5, 1.0], [2.2, 2.7]]), WINDOW, HOP);
  assert.ok(
    atSec(offset) > 2.2 && atSec(offset) <= 2.7,
    `expected the later gap, got ${atSec(offset)}s`
  );
});

test("unbroken speech cuts where the caller already was", () => {
  const samples = region(3);
  assert.strictEqual(quietestOffset(samples, WINDOW, HOP), samples.length);
});

test("a quieter passage wins even when nothing in range is silent", () => {
  // No gap crosses the silence threshold; the chooser still finds the calmest
  // stretch, which is the whole point on a noisy mic.
  const samples = region(3);
  for (let i = Math.floor(1.0 * SAMPLE_RATE); i < Math.floor(1.4 * SAMPLE_RATE); i++) {
    samples[i] = samples[i] > 0 ? 0.05 : -0.05;
  }
  const offset = quietestOffset(samples, WINDOW, HOP);
  assert.ok(
    atSec(offset) > 1.0 && atSec(offset) <= 1.4,
    `expected the calmest stretch, got ${atSec(offset)}s`
  );
});

test("a region too short to hold a window is left alone", () => {
  const samples = region(0.2);
  assert.strictEqual(quietestOffset(samples, WINDOW, HOP), samples.length);
});

test("a degenerate window or hop is left alone rather than dividing by zero", () => {
  const samples = region(3, [[1.0, 1.5]]);
  assert.strictEqual(quietestOffset(samples, 0, HOP), samples.length);
  assert.strictEqual(quietestOffset(samples, WINDOW, 0), samples.length);
  assert.strictEqual(quietestOffset(samples, NaN, HOP), samples.length);
  assert.strictEqual(quietestOffset(samples, WINDOW, Infinity), WINDOW);
});

function referenceQuietestOffset(samples, windowSamples, hopSamples) {
  let best = Infinity;
  let bestEnd = samples.length;
  for (let start = 0; start + windowSamples <= samples.length; start += hopSamples) {
    let sum = 0;
    for (let i = start; i < start + windowSamples; i++) sum += samples[i] * samples[i];
    if (sum <= best) {
      best = sum;
      bestEnd = start + windowSamples;
    }
  }
  return bestEnd;
}

test("block-sum fast path matches a direct scan across aligned and unaligned buffers", () => {
  // Deterministic non-uniform signal with a few quieter valleys and an unaligned tail.
  const samples = new Float32Array(SAMPLE_RATE * 2 + 373);
  for (let i = 0; i < samples.length; i++) {
    const env =
      i >= 7100 && i < 12300 ? 0.04 :
      i >= 21000 && i < 24500 ? 0.08 :
      0.3;
    samples[i] = env * Math.sin(i * 0.13);
  }
  // Fast path (gcd=800, winBlocks=6; gcd=400, winBlocks=12) and fallback path (coprime gcd=1; small block gcd=8).
  for (const [win, hop] of [
    [WINDOW, HOP],
    [4800, 1200],
    [4800, 2000],
    [4801, 800],
    [32, 8],
  ]) {
    assert.strictEqual(
      quietestOffset(samples, win, hop),
      referenceQuietestOffset(samples, win, hop),
      `mismatch for window=${win}, hop=${hop}`
    );
  }
});

test("non-integer window or hop skips the integer gcd fast path without producing NaN", () => {
  const samples = new Float32Array(128).fill(0.2);
  samples.fill(0, 40, 80);
  const offset = quietestOffset(samples, 32.5, 16.25);
  assert.ok(Number.isFinite(offset) && offset >= 0 && offset <= samples.length);
});

test("equal-energy windows of a periodic tone still tie to the latest window", () => {
  // Every window spans whole periods, so all have the same energy; only the
  // summation order differs between paths. The cut must stay at the end.
  const samples = new Float32Array(16000);
  for (let i = 0; i < samples.length; i++) samples[i] = 0.3 * Math.sin((2 * Math.PI * i) / 1600);
  assert.strictEqual(quietestOffset(samples, 1600, 400), samples.length);
});
