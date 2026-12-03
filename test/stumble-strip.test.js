// The bare "um" rule of the stumble backstop (main/util/stumble-strip.js):
// "um" is a word in German and Portuguese, so it is cut only when the text
// reads as English. The rest of the backstop is covered in unit.test.js.

const { test } = require("node:test");
const assert = require("node:assert");

const { stripFillers, stripStumbles, looksEnglish } = require("../main/util/stumble-strip");

test("stripFillers keeps 'um' in German and Portuguese text that carries no other sign of its language", () => {
  // Nothing here is a listed German/Portuguese function word or a letter
  // outside A-Z, so a "not English" test sees no evidence at all. Only a
  // positive sign of English may cost the word.
  const kept = [
    // Portuguese: verb + "um" + noun, the article.
    "Comprei um livro novo.",
    "Vamos tomar um copo.",
    "Ganhei um presente lindo.",
    "Achei um gato na rua.",
    "Li um artigo ontem.",
    "Quero um copo grande.",
    "Ok, comprei um livro novo.",
    // German: "um" + noun ("for", "about").
    "Er rief um Hilfe.",
    "Bitte um Antwort.",
    "Er bat um Verzeihung.",
    "Er wirbt um Kunden.",
    "Ok, er rief um Hilfe.",
    // Borrowed English ("okay", "hello", "yes", "please") is no sign of English.
    "Okay, er rief um Hilfe.",
    "Okay, comprei um livro novo.",
    "Hello, comprei um livro novo.",
    // "Not" and "just" are German words too.
    "Er bat um Hilfe in Not.",
    "Er rief just um Hilfe.",
  ];
  for (const text of kept) {
    assert.strictEqual(stripFillers(text), text, text);
    assert.strictEqual(stripStumbles(text), text, text);
  }
});

test("Romanian function words are not taken for English", () => {
  // Romanian has no word "um", but shares short words with English spelling
  // ("in", "am", "are", "a", "de"): none of them may count as English, or the
  // German and Portuguese rule above would lean on a false signal.
  for (const text of [
    "Am fost in parc cu un prieten.",
    "El are o masina noua.",
    "Ne vedem la ora cinci, bine?",
    "Deci, nu stiu ce sa fac.",
  ]) {
    assert.strictEqual(looksEnglish(text), false, text);
  }
  // Without English evidence a bare "um" stays: leaving a filler in is the
  // cheap mistake. "uh" and "erm" are words in none of these languages.
  assert.strictEqual(stripFillers("Am fost in parc, um, ieri."), "Am fost in parc, um, ieri.");
  assert.strictEqual(stripFillers("Am fost in parc, uh, ieri."), "Am fost in parc, ieri.");
  assert.strictEqual(stripFillers("Comprei, erm, um livro."), "Comprei, um livro.");
});

test("stripFillers still cuts a bare 'um' in text that reads as English", () => {
  const cases = [
    ["So um we should ship it", "So we should ship it"],
    ["I think, um, the build is broken.", "I think, the build is broken."],
    ["Um, okay. Let's go.", "Okay. Let's go."],
    ["Can you um send me the file?", "Can you send me the file?"],
    ["Um, hello there.", "Hello there."],
    ["Wait, um!", "Wait!"],
    ["um... okay", "Okay"],
    // Borrowed words count when the text is nothing else.
    ["Okay, um, thanks.", "Okay, thanks."],
    // An unlisted word first doesn't hide the English one after it.
    ["Jenkins says um the build is broken.", "Jenkins says the build is broken."],
    // An English sentence with one Portuguese word is still English.
    ["We bought um a new livro.", "We bought a new livro."],
  ];
  for (const [text, want] of cases) assert.strictEqual(stripFillers(text), want, text);
  // Any sign of German or Portuguese still keeps the word, English or not.
  const mixed = "Um, we meet um fünf Uhr.";
  assert.strictEqual(stripFillers(mixed), mixed);
});

test("stripFillers keeps 'um' in text with no language signal either way", () => {
  // Placeholders read as no language at all: the word is kept.
  assert.strictEqual(stripFillers("a  b um c"), "a  b um c");
  assert.strictEqual(stripFillers("foo\n, um bar"), "foo\n, um bar");
});
