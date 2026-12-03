// Join transcript fragments with a space; either side may be empty. The one
// rule the live preview's running transcript and the piecewise decode
// (main/chunked-decode.js) both assemble text with, so they can't drift apart.
//
// A fragment decoded on its own starts with a capital, as if a sentence began
// there. Joined where the text before it hasn't finished a sentence, that
// capital is wrong: "I need to make sure this" + "Huge PR is doing well."
// So a fragment's first word goes back to lower case when all of this holds:
//   - the text before it doesn't end a sentence (. ? ! … or a colon, perhaps
//     inside a closing quote or bracket);
//   - the fragment opens with the word itself, not a quote or bracket (quoted
//     speech starts a sentence of its own);
//   - the word is a capital and lower case letters — not "I", "A", an
//     acronym, all caps or mixed case ("PR", "OK", "iPhone", "McDonald's");
//   - its lower-case form is an ordinary English word (util/common-words.js),
//     so a name the list doesn't hold ("Python", "Paris") keeps its capital;
//   - it is not a word of a term in the user's vocabulary, written that way;
//   - the take doesn't write it capitalised mid-sentence anywhere else, not
//     counting other joins ("we signed with Harbor … the Harbor team");
//   - the take reads as English (util/stumble-strip.js): in German, nouns
//     are capitalised mid-sentence, and many are English words too.
// Anything else is left exactly as decoded.

const { COMMON_WORDS } = require("./common-words");
const { looksNonEnglish } = require("./stumble-strip");
const { aliasTerms } = require("../../renderer/aliases");

// The end of a finished sentence, closing quotes and brackets included.
const SENTENCE_END = /[.?!…:。？！]["'”’»)\]]*$/u;
// A fragment's first word, when it is a capital and then lower case letters
// (an apostrophe inside: "Don't"), followed by no other letter or digit.
const LEADING_WORD = /^\p{Lu}\p{Ll}*(?:['’]\p{Ll}+)?(?![\p{L}\p{N}])/u;
// What opens a quotation or an aside: a word right after one starts it.
const OPENER = /["'“‘«([]$/u;

/** @param {string} s */
function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Is `word` written capitalised mid-sentence in `text`, anywhere but at the
// offsets in `joins`?
/**
 * @param {string} text
 * @param {string} word
 * @param {Set<number>} joins
 */
function namedElsewhere(text, word, joins) {
  const re = new RegExp(`(?<![\\p{L}\\p{N}'’])${escapeRegExp(word)}(?![\\p{L}\\p{N}])`, "gu");
  for (const m of text.matchAll(re)) {
    if (joins.has(m.index)) continue;
    const before = text.slice(0, m.index);
    const prev = before.trimEnd();
    if (!prev || SENTENCE_END.test(prev) || OPENER.test(before)) continue;
    return true;
  }
  return false;
}

// Every word of the user's vocabulary terms, as written.
/**
 * @param {string[] | undefined} terms
 * @returns {Set<string>}
 */
function termWords(terms) {
  /** @type {Set<string>} */
  const out = new Set();
  for (const t of terms || []) for (const w of String(t).split(/[^\p{L}\p{N}'’]+/u)) if (w) out.add(w);
  return out;
}

// `text` with the first word after each join offset in `joins` lower-cased
// where the rules above say so.
/**
 * @param {string} text
 * @param {number[]} joins
 * @param {string[]} [terms]
 * @returns {string}
 */
function fixJoins(text, joins, terms) {
  if (!joins.length || looksNonEnglish(text)) return text;
  const at = new Set(joins);
  let vocabulary = null;
  let out = text;
  for (const j of joins) {
    if (SENTENCE_END.test(out.slice(0, j).trimEnd())) continue;
    const m = LEADING_WORD.exec(out.slice(j));
    if (!m) continue;
    const word = m[0];
    if (word.length < 2 || !COMMON_WORDS.has(word.toLowerCase().replace(/’/g, "'"))) continue;
    vocabulary ??= termWords(terms);
    if (vocabulary.has(word) || namedElsewhere(out, word, at)) continue;
    // ASCII words only (the list's), so the length doesn't change.
    out = out.slice(0, j) + word[0].toLowerCase() + out.slice(j + 1);
  }
  return out;
}

/**
 * Join fragments in order with single spaces, skipping empty ones, and fix
 * the capital a fragment decoded on its own brings to a join mid-sentence.
 * @param {(string | null | undefined)[]} parts
 * @param {{ terms?: string[] }} [opts] the user's vocabulary terms
 * @returns {string}
 */
function joinAll(parts, { terms } = {}) {
  const kept = parts.filter((p) => !!p);
  if (kept.length < 2) return kept[0] || "";
  // filter(!!p) above leaves only non-empty strings.
  let text = /** @type {string} */ (kept[0]);
  const joins = [];
  for (const p of kept.slice(1)) {
    joins.push(text.length + 1);
    text = `${text} ${p}`;
  }
  return fixJoins(text, joins, terms);
}

/**
 * Two fragments, as joinAll joins them.
 * @param {string} a
 * @param {string} b
 * @param {{ terms?: string[] }} [opts]
 * @returns {string}
 */
function joinText(a, b, opts) {
  return joinAll([a, b], opts);
}

/**
 * The vocabulary terms the join rule keeps capitals for: the dictionary's
 * terms and every alias's spelling (cleanup.dictionary, cleanup.aliases).
 * Never throws: a list it can't read only costs the capitals it would have
 * kept, never the dictation.
 * @param {{ dictionary?: unknown, aliases?: unknown }} [cleanupCfg]
 * @returns {string[]}
 */
function vocabularyTerms(cleanupCfg) {
  const read = (/** @type {() => string[]} */ list) => {
    try {
      return list();
    } catch {
      return [];
    }
  };
  const dictionary = read(() => (Array.isArray(cleanupCfg?.dictionary) ? cleanupCfg.dictionary.map(String) : []));
  const aliases = read(() => aliasTerms(Array.isArray(cleanupCfg?.aliases) ? cleanupCfg.aliases : []));
  return [...dictionary, ...aliases];
}

module.exports = { joinText, joinAll, vocabularyTerms };
