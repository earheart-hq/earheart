// `wholeTake`: a take within the cap is decoded both whole and in pieces, and
// the whole decode is kept unless the pieces hold far more words (the model
// dropped a sentence from the whole buffer). See "Short takes: one decode or
// pieces" in docs/long-recordings.md.

const { test } = require("node:test");
const assert = require("node:assert");

const { transcribeChunked } = require("../main/chunked-decode");
const { encodeWav, wavDurationSec } = require("../main/util/wav");

const SR = 16000;

function speechWav(seconds, loud) {
  const samples = new Int16Array(Math.round(seconds * SR));
  for (const [from, to] of loud) {
    for (let i = Math.floor(from * SR); i < Math.floor(to * SR); i++) samples[i] = i % 2 ? 8000 : -8000;
  }
  return encodeWav(samples, SR);
}

// Two utterances, 0-5.3 s and 5.7-10 s: two pieces, or one 10 s decode.
const twoUtterances = () =>
  speechWav(10, [
    [0, 5.3],
    [5.7, 10],
  ]);

// A worker answering by input length: the whole take, or either piece.
function worker(texts) {
  const inputs = [];
  return {
    inputs,
    runTranscribe: async (w) => {
      const sec = wavDurationSec(w);
      inputs.push(+sec.toFixed(1));
      if (sec > 9) {
        if (texts.whole instanceof Error) throw texts.whole;
        return texts.whole;
      }
      return sec > 5 ? texts.first : texts.second;
    },
  };
}

test("whole take: the whole decode is kept when the pieces hold no more words", async () => {
  const w = worker({
    whole: "Okay, can you do another review? I need to make sure this huge PR is doing well.",
    first: "Okay, can you do another review? I need to make sure this",
    second: "Huge PR is doing well.",
  });
  const r = await transcribeChunked(twoUtterances(), { runTranscribe: w.runTranscribe, wholeTake: true });
  assert.deepStrictEqual(w.inputs, [5.5, 4.5, 10]);
  assert.strictEqual(r.text, "Okay, can you do another review? I need to make sure this huge PR is doing well.");
  assert.deepStrictEqual([r.partial, r.chose], [false, "whole"]);
});

test("whole take: the pieces win when the whole decode dropped a sentence", async () => {
  const w = worker({
    whole: "The crust is about seventy kilometers thick.",
    first: "The crust is about seventy kilometers thick.",
    second: "Fellow wrestlers also paid tribute to Luna.",
  });
  const r = await transcribeChunked(twoUtterances(), { runTranscribe: w.runTranscribe, wholeTake: true });
  assert.strictEqual(
    r.text,
    "The crust is about seventy kilometers thick. Fellow wrestlers also paid tribute to Luna."
  );
  assert.strictEqual(r.chose, "pieces");
});

test("whole take: a word or two more in the pieces is not a dropped sentence", async () => {
  // Fragments decoded alone invent short words ("S", "J."): no reason to
  // give up the whole decode.
  const w = worker({ whole: "one two three four five six", first: "one two three S", second: "four five six J." });
  const r = await transcribeChunked(twoUtterances(), { runTranscribe: w.runTranscribe, wholeTake: true });
  assert.deepStrictEqual([r.text, r.chose], ["one two three four five six", "whole"]);
});

test("whole take: a whole decode that fails leaves the pieces' result as it was", async () => {
  const w = worker({ whole: new Error("bad audio"), first: "first part", second: "second part" });
  const r = await transcribeChunked(twoUtterances(), { runTranscribe: w.runTranscribe, wholeTake: true });
  assert.deepStrictEqual([r.text, r.partial, r.chose], ["first part second part", false, "pieces"]);
});

test("whole take: pieces that lost one to the worker give way to a whole decode that has the words", async () => {
  const dead = Object.assign(new Error("speech decoded to no text"), { code: "BAD" });
  const inputs = [];
  const r = await transcribeChunked(twoUtterances(), {
    runTranscribe: async (w) => {
      const sec = wavDurationSec(w);
      inputs.push(+sec.toFixed(1));
      if (sec > 9) return "first part second part";
      if (sec > 5) throw dead;
      return "second part";
    },
    wholeTake: true,
  });
  assert.deepStrictEqual([r.text, r.partial, r.chose], ["first part second part", false, "whole"]);
});

test("whole take: a take that is one piece anyway is decoded once", async () => {
  const w = worker({ whole: "all of it", first: "", second: "" });
  const r = await transcribeChunked(speechWav(10, [[0, 10]]), { runTranscribe: w.runTranscribe, wholeTake: true });
  assert.deepStrictEqual(w.inputs, [10]);
  assert.strictEqual(r.text, "all of it");
});

test("whole take: a take over the cap is only decoded in pieces", async () => {
  const inputs = [];
  await transcribeChunked(
    speechWav(30, [
      [0, 14],
      [14.5, 30],
    ]),
    {
      runTranscribe: async (w) => {
        inputs.push(+wavDurationSec(w).toFixed(1));
        return "w";
      },
      wholeTake: true,
    }
  );
  assert.ok(
    inputs.every((s) => s <= 20),
    `inputs ${inputs}`
  );
  assert.strictEqual(inputs.length, 2);
});

test("whole take: the committed prefix leads either result, and decode time counts the pieces only", async () => {
  const w = worker({ whole: "huge PR is doing well", first: "huge PR", second: "is doing well" });
  const ms = [];
  const r = await transcribeChunked(twoUtterances(), {
    runTranscribe: async (wav, opts) => {
      opts?.onDecodeMs?.(100);
      return w.runTranscribe(wav);
    },
    wholeTake: true,
    prefixText: "I need to make sure this",
    onDecodeMs: (m) => ms.push(m),
  });
  assert.strictEqual(r.text, "I need to make sure this huge PR is doing well");
  // The realtime estimate learns from the piecewise decode, as before.
  assert.strictEqual(ms.length, 2);
});

test("whole take: off by default", async () => {
  const w = worker({ whole: "whole", first: "a", second: "b" });
  const r = await transcribeChunked(twoUtterances(), { runTranscribe: w.runTranscribe });
  assert.deepStrictEqual(w.inputs, [5.5, 4.5]);
  assert.strictEqual(r.text, "a b");
});
