// A piece decoded on its own starts with a capital, as if a sentence began
// there; joined mid-sentence that capital is wrong ("I need to make sure this
// Huge PR is doing well."). joinText takes it back to lower case when it is
// plainly an ordinary word, and leaves everything else alone.

const { test } = require("node:test");
const assert = require("node:assert");

const { joinText, joinAll, vocabularyTerms } = require("../main/util/join-text");
const { transcribeChunked } = require("../main/chunked-decode");
const { encodeWav } = require("../main/util/wav");

test("join case: an ordinary word capitalised mid-sentence goes back to lower case", () => {
  assert.strictEqual(
    joinText("I need to make sure this", "Huge PR is doing well."),
    "I need to make sure this huge PR is doing well."
  );
  assert.strictEqual(joinText("and then,", "After that we left."), "and then, after that we left.");
  assert.strictEqual(joinText("it was the", "Best of times"), "it was the best of times");
  assert.strictEqual(joinText("so", "Don't worry."), "so don't worry.");
});

test("join case: after a finished sentence the capital stays", () => {
  for (const left of [
    "Can you do another review?",
    "Done.",
    "Wow!",
    "Wait…",
    'He said "stop."',
    "(It works.)",
    "Note:",
  ])
    assert.strictEqual(joinText(left, "Huge PR."), `${left} Huge PR.`);
});

test("join case: I, acronyms, all-caps and mixed case stay as decoded", () => {
  assert.strictEqual(joinText("and then", "I left."), "and then I left.");
  assert.strictEqual(joinText("and then", "I'm done."), "and then I'm done.");
  assert.strictEqual(joinText("make sure this", "PR is fine."), "make sure this PR is fine.");
  assert.strictEqual(joinText("we use", "OK as a reply."), "we use OK as a reply.");
  assert.strictEqual(joinText("open", "iPhone settings"), "open iPhone settings");
  assert.strictEqual(joinText("open", "McDonald's"), "open McDonald's");
  assert.strictEqual(joinText("plan", "A it is."), "plan A it is.");
});

test("join case: a word that isn't plainly ordinary stays capitalised", () => {
  // Not in the common-word list: a name, a product, a place.
  assert.strictEqual(joinText("written in", "Python today."), "written in Python today.");
  assert.strictEqual(joinText("we flew to", "Paris yesterday."), "we flew to Paris yesterday.");
  assert.strictEqual(joinText("ask", "Daniel about it."), "ask Daniel about it.");
  // Ordinary words that are names as often as not.
  assert.strictEqual(joinText("talk to", "Will about it."), "talk to Will about it.");
  assert.strictEqual(joinText("see you in", "May then."), "see you in May then.");
});

test("join case: a word capitalised mid-sentence elsewhere in the take is a name", () => {
  // "Harbor" is an ordinary word, but the take writes it capitalised where no
  // sentence starts, so the speaker means a name.
  const parts = ["We signed with", "Harbor last week, and the Harbor team was happy."];
  assert.strictEqual(joinAll(parts), "We signed with Harbor last week, and the Harbor team was happy.");
  // Only once, at the join itself: no evidence, so lower case.
  assert.strictEqual(joinAll(["the boat left the", "Harbor at noon."]), "the boat left the harbor at noon.");
  // At the start of a sentence elsewhere is no evidence either.
  assert.strictEqual(
    joinAll(["the boat left the", "Harbor at noon. Harbor fees are high."]),
    "the boat left the harbor at noon. Harbor fees are high."
  );
  // Another join is no evidence: its capital is the same artefact.
  assert.strictEqual(joinAll(["we left the", "Harbor and the", "Harbor"]), "we left the harbor and the harbor");
});

test("join case: a word in the user's vocabulary stays as written there", () => {
  assert.strictEqual(joinText("we shipped", "Huge yesterday.", { terms: ["Huge"] }), "we shipped Huge yesterday.");
  assert.strictEqual(
    joinText("open the", "Swift Package Manager", { terms: ["Swift Package Manager"] }),
    "open the Swift Package Manager"
  );
  // A term written in lower case is no reason to keep a capital.
  assert.strictEqual(joinText("this", "Huge PR", { terms: ["huge"] }), "this huge PR");
});

test("join case: text that isn't English keeps every capital", () => {
  // German nouns are capitalised mid-sentence, and many are English words too.
  assert.strictEqual(joinText("ich habe das", "Problem gelöst."), "ich habe das Problem gelöst.");
  assert.strictEqual(joinText("wir sehen das", "Problem"), "wir sehen das Problem");
});

test("join case: a quote or bracket opening the piece keeps its capital", () => {
  // Quoted speech starts its own sentence.
  assert.strictEqual(joinText("he said", '"Great job" twice.'), 'he said "Great job" twice.');
  assert.strictEqual(joinText("the list", "(Huge items first)"), "the list (Huge items first)");
});

test("join case: either side empty passes the other through unchanged", () => {
  assert.strictEqual(joinText("", "Huge PR."), "Huge PR.");
  assert.strictEqual(joinText("this", ""), "this");
  assert.strictEqual(joinAll(["", "Huge PR.", ""]), "Huge PR.");
});

test("join case: pieces decoded apart are joined with the rule", async () => {
  // Two stretches of speech with a pause between: two decodes.
  const samples = new Int16Array(10 * 16000);
  for (let i = 0; i < samples.length; i++) {
    const t = i / 16000;
    if (t < 5.3 || t >= 5.7) samples[i] = i % 2 ? 8000 : -8000;
  }
  const texts = ["Okay. I need to make sure this", "Huge PR is doing well."];
  let n = 0;
  const r = await transcribeChunked(encodeWav(samples, 16000), { runTranscribe: async () => texts[n++] });
  assert.strictEqual(n, 2);
  assert.strictEqual(r.text, "Okay. I need to make sure this huge PR is doing well.");
  // The committed live-preview text before the tail is a join too.
  n = 1;
  const tail = await transcribeChunked(encodeWav(samples.subarray(5.5 * 16000), 16000), {
    runTranscribe: async () => texts[n++],
    prefixText: "Okay. I need to make sure this",
  });
  assert.strictEqual(tail.text, "Okay. I need to make sure this huge PR is doing well.");
});

test("join case: the vocabulary is the dictionary and the aliases' spellings, and never throws", () => {
  assert.deepStrictEqual(
    vocabularyTerms({ dictionary: ["Huge"], aliases: [{ term: "Earheart", heard: ["air heart"] }] }),
    ["Huge", "Earheart"]
  );
  assert.deepStrictEqual(vocabularyTerms(undefined), []);
  const broken = [
    {
      term: "Earheart",
      get heard() {
        throw new Error("boom");
      },
    },
  ];
  // A list the app can't read costs only the capitals it would have kept.
  assert.deepStrictEqual(vocabularyTerms({ dictionary: ["Huge"], aliases: broken }), ["Huge"]);
});
