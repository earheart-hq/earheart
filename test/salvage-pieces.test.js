// A broken live-preview snapshot's committed chunks in the final decode
// (main/chunked-decode.js): where their edges cut the take, and when their
// words beat the pieces decoded under them.
//
// The reporting take (test/fixtures/huge-pr-review-join.wav, 9.6 s, 16 kHz):
// "Okay. Uh can you do another review? I need to make sure this huge PR is
// doing well.", with a pause at 5.29-5.69 s. Its live preview committed a
// chunk at 5.2 s, inside the last of "this". Cut there, the final pass decoded
// 0-5.2 s to just "Okay." — non-empty, so the chunk's words were never used —
// and the 0.2 s sliver up to the pause to nothing: "Okay. Huge PR is doing
// well.", two thirds of the words gone.

const { test } = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const { transcribeChunked } = require("../main/chunked-decode");
const { encodeWav, wavDurationSec } = require("../main/util/wav");

const SR = 16000;
const salvage = (fromSec, toSec, text) => ({ from: Math.round(fromSec * SR), to: Math.round(toSec * SR), text });

// Loud at the given [startSec, endSec] ranges, silent elsewhere.
function speechWav(seconds, loud) {
  const samples = new Int16Array(Math.round(seconds * SR));
  for (const [from, to] of loud) {
    for (let i = Math.floor(from * SR); i < Math.floor(to * SR); i++) samples[i] = i % 2 ? 8000 : -8000;
  }
  return encodeWav(samples, SR);
}

test("salvage pieces: a chunk edge just short of a pause is cut at the pause, with no sliver piece", async () => {
  // Speech 0-5.3 s and 5.7-10 s; the chunk was committed at 5.2 s, 0.1 s
  // before the pause starts.
  const inputs = [];
  const r = await transcribeChunked(
    speechWav(10, [
      [0, 5.3],
      [5.7, 10],
    ]),
    {
      runTranscribe: async (w) => {
        inputs.push(+wavDurationSec(w).toFixed(2));
        return `p${inputs.length - 1}`;
      },
      salvageChunks: [salvage(0, 5.2, "live words"), salvage(5.2, 10, "more live words")],
    }
  );
  assert.deepStrictEqual(
    r.pieces.map((p) => +(p.fromFrame / SR).toFixed(2)),
    [0, 5.5],
    "one cut, in the middle of the pause"
  );
  assert.deepStrictEqual(inputs, [5.5, 4.5]);
  assert.deepStrictEqual([r.text, r.partial], ["p0 p1", false]);
});

test("salvage pieces: a chunk moved to the pause still stands in for the pieces under it", async () => {
  const r = await transcribeChunked(
    speechWav(10, [
      [0, 5.3],
      [5.7, 10],
    ]),
    {
      runTranscribe: async (w) => {
        if (wavDurationSec(w) > 5) throw Object.assign(new Error("engine process exited"), { code: "ENGINE_EXITED" });
        return "huge PR is doing well";
      },
      salvageChunks: [salvage(0, 5.2, "okay can you do another review")],
    }
  );
  assert.strictEqual(r.text, "okay can you do another review huge PR is doing well");
});

test("salvage pieces: a chunk edge far from any pause is still a cut where it was", async () => {
  const inputs = [];
  await transcribeChunked(
    speechWav(10, [
      [0, 5.3],
      [5.7, 10],
    ]),
    {
      runTranscribe: async (w) => {
        inputs.push(+wavDurationSec(w).toFixed(2));
        return "w";
      },
      salvageChunks: [salvage(0, 3, "live")],
    }
  );
  assert.deepStrictEqual(inputs, [3, 2.5, 4.5]);
});

test("salvage pieces: a piece decoded to far fewer words than its chunk heard gives way to the chunk", async () => {
  // 0-5.3 s of speech decoded to one word; the live preview heard eleven.
  const r = await transcribeChunked(
    speechWav(10, [
      [0, 5.3],
      [5.7, 10],
    ]),
    {
      runTranscribe: async (w) => (wavDurationSec(w) > 5 ? "Okay." : "huge PR is doing well."),
      salvageChunks: [salvage(0, 5.5, "Okay. Uh can you do another review? I need to make sure this")],
    }
  );
  assert.strictEqual(r.text, "Okay. Uh can you do another review? I need to make sure this huge PR is doing well.");
  assert.strictEqual(r.partial, false, "every word was delivered");
  assert.deepStrictEqual(
    r.pieces.map((p) => !!p.salvaged),
    [true, false]
  );
});

test("salvage pieces: the same shortfall over a long chunk is one missing sentence too", async () => {
  // 15 s of speech, three pieces under one chunk; the pieces lost a sentence
  // (8 of 32 words): more than half a word per second of speech is missing.
  const words = (n, w) => Array(n).fill(w).join(" ");
  const r = await transcribeChunked(
    speechWav(16, [
      [0, 5],
      [5.5, 10.5],
      [11, 16],
    ]),
    {
      runTranscribe: async () => words(8, "a"),
      salvageChunks: [salvage(0, 16, words(32, "b"))],
    }
  );
  assert.strictEqual(r.text, words(32, "b"));
});

test("salvage pieces: a piece that is mostly silence keeps its own words", async () => {
  // 0.6 s of speech in a 5.5 s piece: "yes I think so" can't all be in there,
  // so the chunk claiming it is not evidence that the piece lost words.
  const r = await transcribeChunked(
    speechWav(12, [
      [0, 0.6],
      [5.7, 12],
    ]),
    {
      runTranscribe: async (w) => (wavDurationSec(w) < 6 ? "Yes." : "the rest of it is here, all of it."),
      salvageChunks: [salvage(0, 5.5, "yes I think so"), salvage(5.5, 12, "the rest of it is here, all of it.")],
      minUtteranceSec: 0,
    }
  );
  assert.strictEqual(r.text, "Yes. the rest of it is here, all of it.");
});

test("salvage pieces: a few words fewer than the chunk is decoder disagreement, not loss", async () => {
  const r = await transcribeChunked(speechWav(10, [[0, 10]]), {
    runTranscribe: async () => "one two three four five six seven eight nine ten eleven twelve thirteen fourteen",
    salvageChunks: [
      salvage(
        0,
        10,
        "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen"
      ),
    ],
  });
  assert.strictEqual(r.text, "one two three four five six seven eight nine ten eleven twelve thirteen fourteen");
});

/* ---------------- the reporting take, replayed ---------------- */

// Every input the real int8 Parakeet model was given for this take, by the
// sha1 of the WAV, with what it decoded (recorded by
// scripts/piece-joins-check.js --record). A request that isn't in the
// recording fails the piece, so a change to the cuts shows up here.
const FIXTURE = path.join(__dirname, "fixtures", "huge-pr-review-join.wav");
const REPLAY = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "huge-pr-review-join.replay.json"), "utf8"));

function replayWorker() {
  return async (w) => {
    const sha = crypto.createHash("sha1").update(w).digest("hex");
    if (!(sha in REPLAY.decodes)) throw Object.assign(new Error(`no recorded decode for ${sha}`), { code: "REPLAY" });
    return REPLAY.decodes[sha];
  };
}

for (const scenario of REPLAY.scenarios) {
  test(`salvage pieces: the reporting take, ${scenario.name}, keeps every word`, async () => {
    const r = await transcribeChunked(fs.readFileSync(FIXTURE), {
      runTranscribe: replayWorker(),
      ...scenario.options,
    });
    assert.strictEqual(r.partial, false);
    for (const word of ["Okay", "another", "review", "need", "make", "sure", "this", "PR", "doing", "well"])
      assert.ok(r.text.includes(word), `"${word}" in ${JSON.stringify(r.text)}`);
    assert.strictEqual(r.text, scenario.expected);
  });
}
