// The pure parts of scripts/eval-short-takes.js: what counts as a stray
// capital, and where the simulated overlay commits live-preview chunks.

const { test } = require("node:test");
const assert = require("node:assert");

const { strayCapitals, liveChunks, parseArgs } = require("../scripts/eval-short-takes");

const SR = 16000;

test("eval short takes: a stray capital is mid-sentence and lower case in the reference", () => {
  const ref = "I need to make sure this huge PR is doing well. Many thanks to Luna.";
  assert.deepStrictEqual(strayCapitals(ref, "I need to make sure this Huge PR is doing well."), ["this Huge"]);
  // After a sentence end, "I", acronyms and names the reference capitalises: none.
  assert.deepStrictEqual(strayCapitals(ref, "Okay. Many thanks to Luna, I'm sure. PR"), []);
});

test("eval short takes: chunks commit at the first quiet tick past the soft target, or are forced at twice it", () => {
  const sound = (seconds, quiet) => {
    const pcm = new Int16Array(seconds * SR);
    for (let i = 0; i < pcm.length; i++) pcm[i] = i >= quiet[0] * SR && i < quiet[1] * SR ? 0 : i % 2 ? 8000 : -8000;
    return pcm;
  };
  // Quiet at 6-7.5 s: the 7.2 s tick is past 5 s and its last 0.3 s is quiet.
  assert.deepStrictEqual(liveChunks(sound(15, [6, 7.5]), { chunkSeconds: 5 }), [[0, 7.2 * SR]]);
  // No pause: forced on the first tick at 10 s or more (10.8 s), at the
  // latest of equally loud windows.
  assert.deepStrictEqual(liveChunks(sound(15, [0, 0]), { chunkSeconds: 5 }), [[0, 10.8 * SR]]);
});

test("eval short takes: arguments", () => {
  const o = parseArgs([
    "--cache-dir",
    "c",
    "--model-dir",
    "m",
    "--out",
    "o.json",
    "--modes",
    "whole,hybrid",
    "--take",
    "a.wav=Hi there.",
  ]);
  assert.deepStrictEqual([o.cacheDir, o.modelDir, o.out, o.modes], ["c", "m", "o.json", ["whole", "hybrid"]]);
  assert.deepStrictEqual(o.takes, [{ file: "a.wav", ref: "Hi there." }]);
  assert.throws(() => parseArgs(["--modes", "nope"]), /unknown mode/);
  assert.throws(() => parseArgs(["--seed"]), /--seed needs a value/);
  assert.throws(() => parseArgs(["--take=bad"]), /--take needs/);
  assert.throws(() => parseArgs(["--bad=flag"]), /unknown argument: --bad=flag/);
  assert.strictEqual(parseArgs(["--no-sandbox", "--code", "--next"]).code, "--next");
  assert.deepStrictEqual(parseArgs(["--take=a.wav=a=b"]).takes, [{ file: "a.wav", ref: "a=b" }]);
});
