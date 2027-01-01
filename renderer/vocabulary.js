// Shared by the settings form and main: merge concurrent dictionary edits by
// intent, retaining additions made in the correction window while a form is open.
/**
 * @param {unknown} terms
 * @returns {string[]}
 */
function vocabularyTerms(terms) {
  return [...termSet(terms)];
}

/** @param {unknown} terms */
function termSet(terms) {
  /** @type {Set<string>} */
  const unique = new Set();
  for (const raw of Array.isArray(terms) ? terms : []) {
    const term = typeof raw === "string" ? raw.trim() : "";
    if (term) unique.add(term);
  }
  return unique;
}

/**
 * @param {unknown} baseline
 * @param {unknown} edited
 * @param {unknown} live
 * @returns {string[]}
 */
function mergeVocabulary(baseline, edited, live) {
  const before = termSet(baseline);
  const wanted = termSet(edited);
  const merged = termSet(live);
  for (const term of before) if (!wanted.has(term)) merged.delete(term);
  for (const term of wanted) if (!before.has(term)) merged.add(term);
  return [...merged];
}

// Keep the form's line formatting while adding/removing concurrent terms.
// A blank line the user is currently typing on must not vanish on an update.
/**
 * @param {unknown} baseline
 * @param {string} text
 * @param {unknown} live
 * @returns {string}
 */
function mergeVocabularyText(baseline, text, live) {
  const draft = text.split("\n");
  const merged = new Set(mergeVocabulary(baseline, draft, live));
  const lines = draft.filter((line) => !line.trim() || merged.has(line.trim()));
  for (const line of lines) merged.delete(line.trim());
  return [...lines, ...merged].join("\n");
}

// Limits on the user's own dictionary, including remembered spellings.
const VOCAB_LIMITS = { termChars: 120, terms: 256, chars: 8192 };

// The window's i18n client, or main's controller where main loads this file.
// Numbers go in as strings so they read exactly as before (no grouping).
function vocabularyI18n() {
  return typeof i18n !== "undefined" ? i18n : require("../main/i18n");
}

/** @param {unknown} term */
function validTerm(term) {
  return (
    typeof term === "string" &&
    term.length > 0 &&
    term.length <= VOCAB_LIMITS.termChars &&
    !/[\r\n\x00-\x1f\x7f]/.test(term)
  );
}

// Why a dictionary cannot be saved as it stands, or "" when it is within
// VOCAB_LIMITS. Settings blocks Save on this rather than dropping terms, so a
// big paste is never silently truncated.
/**
 * @param {unknown} terms
 * @returns {string}
 */
function dictionaryProblem(terms) {
  const list = vocabularyTerms(terms);
  const long = list.find((term) => !validTerm(term));
  const { t } = vocabularyI18n();
  if (long) return t("vocab.invalidTerm", { term: long.slice(0, 24), max: String(VOCAB_LIMITS.termChars) });
  if (list.length > VOCAB_LIMITS.terms) {
    return t("vocab.tooManyTerms", {
      count: String(list.length),
      max: String(VOCAB_LIMITS.terms),
      extra: String(list.length - VOCAB_LIMITS.terms),
    });
  }
  const chars = list.join("\n").length;
  if (chars > VOCAB_LIMITS.chars)
    return t("vocab.tooManyChars", { count: String(chars), max: String(VOCAB_LIMITS.chars) });
  return "";
}

// Ignore duplicates. Report invalid or over-limit additions as skipped.
/**
 * @param {unknown} terms
 * @param {unknown} additions
 * @returns {{ terms: string[], added: string[], skipped: string[] }}
 */
function addVocabulary(terms, additions) {
  const dictionary = termSet(terms);
  let chars = [...dictionary].join("\n").length;
  const added = [];
  const skipped = [];
  for (const raw of termSet(additions)) {
    if (dictionary.has(raw)) continue;
    const grown = chars + (dictionary.size ? 1 : 0) + raw.length;
    if (!validTerm(raw) || dictionary.size >= VOCAB_LIMITS.terms || grown > VOCAB_LIMITS.chars) {
      skipped.push(raw);
      continue;
    }
    dictionary.add(raw);
    chars = grown;
    added.push(raw);
  }
  return { terms: [...dictionary], added, skipped };
}

/**
 * @param {unknown} terms
 * @param {unknown} spelling
 * @returns {string[]}
 */
function rememberVocabulary(terms, spelling) {
  if (typeof spelling !== "string" || !spelling.trim()) throw new Error(vocabularyI18n().t("vocab.enterSpelling"));
  const term = spelling.trim();
  if (!validTerm(term)) {
    throw new Error(vocabularyI18n().t("vocab.spellingTooLong"));
  }
  const { terms: dictionary, skipped } = addVocabulary(terms, [term]);
  if (skipped.length) throw new Error(vocabularyI18n().t("vocab.full"));
  return dictionary;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    vocabularyTerms,
    mergeVocabulary,
    mergeVocabularyText,
    rememberVocabulary,
    addVocabulary,
    dictionaryProblem,
    VOCAB_LIMITS,
  };
}
