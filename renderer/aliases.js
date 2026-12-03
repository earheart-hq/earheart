// Dictionary aliases (#335): explicit "when you hear X, write Y" rules, applied
// to every delivered transcript whether cleanup runs or not. Shared by main
// (settings load, the pipeline, IPC) and the settings and correction windows
// (classic-script globals there, like vocabulary.js).
//
// Stored as cleanup.aliases: [{ term: "Earheart", heard: ["air heart"] }], one
// record per canonical term, beside cleanup.dictionary (which is unchanged).
//
// Matching rules, all in applyAliases:
// - One pass, left to right; at each position the longest heard form wins.
//   Replaced text is never scanned again, so replacements never chain.
// - Case-insensitive (Unicode simple case folding); the canonical term is
//   written exactly as stored.
// - Whole words only: no letter, mark, digit or underscore on either side.
// - Whitespace inside a heard form matches any run of whitespace.
// - The text is compared in NFC; when nothing is replaced it is returned as it
//   came in, byte for byte.
// - Backtick code (inline and fenced), URLs and path-like tokens are left
//   alone, as is any match touching one.

/** @typedef {{ term: string, heard: string[] }} AliasRecord */
/** A rule a new one clashes with. @typedef {{ at: number, kind: number, message: () => string }} AliasClash */
/** One heard form and the term it becomes. @typedef {{ heard: string, term: string }} AliasPair */
/**
 * @typedef {object} AliasIndex
 * @property {Map<string, string>} owned
 * @property {Map<string, Set<string>>} termOwners
 * @property {Map<string, number>} order
 */

const ALIAS_TEXT_MAX = 120;
const ALIAS_HEARD_MAX = 256;

// A heard form's identity: what two spellings must share to be the same alias.
// It must agree exactly with the matcher's /iu flag (Unicode simple case
// folding): σ/ς/Σ, s/ſ, µ/μ and ß/ẞ are one alias, while ß/ss and ı/i, which
// /iu keeps apart, stay two. Each code point maps to the lowercase of its
// uppercase (µ → Μ → μ, ſ → S → s), or failing that its lowercase, but only
// when that is one code point /iu itself calls equal, so the key can't drift
// from the matcher.
/** @type {Map<string, string>} */
const FOLDED = new Map();
/** @param {string} ch */
function foldChar(ch) {
  let folded = FOLDED.get(ch);
  if (folded !== undefined) return folded;
  const same = new RegExp(`^${escapeRegExp(ch)}$`, "iu");
  folded =
    [ch.toUpperCase().toLowerCase(), ch.toLowerCase()].find(
      (candidate) => [...candidate].length === 1 && same.test(candidate)
    ) ?? ch;
  FOLDED.set(ch, folded);
  return folded;
}

/**
 * @param {unknown} text
 * @returns {string}
 */
function aliasKey(text) {
  const phrase = String(text).normalize("NFC").trim().replace(/\s+/gu, " ");
  return Array.from(phrase, foldChar).join("");
}

// The window's i18n client, or main's controller where main loads this file:
// messages are formatted in the current UI language when they are made.
function aliasesI18n() {
  return typeof i18n !== "undefined" ? i18n : require("../main/i18n");
}

/** @param {unknown} text */
function cleanPhrase(text) {
  return String(text).normalize("NFC").trim().replace(/\s+/gu, " ");
}

// Why `text` can't be a term or heard form, or "" when it can. `what` is
// "term" (a spelling) or "heard" (the words you heard).
/**
 * @param {unknown} text
 * @param {"term" | "heard"} what
 * @returns {string}
 */
function phraseProblem(text, what) {
  const { t } = aliasesI18n();
  const term = what === "term";
  if (typeof text !== "string" || !text.trim()) return term ? t("vocab.alias.enterTerm") : t("vocab.alias.enterHeard");
  if (/[\x00-\x1f\x7f]/.test(text.trim())) return term ? t("vocab.alias.termOneLine") : t("vocab.alias.heardOneLine");
  const phrase = cleanPhrase(text);
  if (phrase.length > ALIAS_TEXT_MAX) {
    return term
      ? t("vocab.alias.termTooLong", { max: ALIAS_TEXT_MAX })
      : t("vocab.alias.heardTooLong", { max: ALIAS_TEXT_MAX });
  }
  if (!/[\p{L}\p{N}]/u.test(phrase)) return term ? t("vocab.alias.termNoLetter") : t("vocab.alias.heardNoLetter");
  return "";
}

// What the conflict checks look up, kept in step with a growing list of
// records so bulk callers (normalizeAliases, parseAliases) check each rule in
// O(1) instead of rescanning every record:
// - owned: heard key → the term it becomes
// - termOwners: term key → the terms spelled that way
// - order: term → its record's position, so a rule clashing with several
//   records reports the earliest one, as a scan in record order would
/** @returns {AliasIndex} */
function newAliasIndex() {
  return { owned: new Map(), termOwners: new Map(), order: new Map() };
}

/**
 * @param {AliasIndex} index
 * @param {string} term
 */
function indexTerm(index, term) {
  if (!index.order.has(term)) index.order.set(term, index.order.size);
  const termKey = aliasKey(term);
  let set = index.termOwners.get(termKey);
  if (!set) {
    set = new Set();
    index.termOwners.set(termKey, set);
  }
  set.add(term);
}

/**
 * @param {AliasIndex} index
 * @param {string} key
 * @param {string} term
 */
function indexHeard(index, key, term) {
  index.owned.set(key, term);
}

/** @param {AliasRecord[]} records */
function aliasIndexOf(records) {
  const index = newAliasIndex();
  for (const record of records) {
    indexTerm(index, record.term);
    for (const heard of record.heard) indexHeard(index, aliasKey(heard), record.term);
  }
  return index;
}

/**
 * @param {string} heard
 * @param {string} term
 */
function checkPhraseInputs(heard, term) {
  const termProblem = phraseProblem(term, "term");
  if (termProblem) throw new Error(termProblem);
  const heardProblem = phraseProblem(heard, "heard");
  if (heardProblem) throw new Error(heardProblem);
  const key = aliasKey(heard);
  const canonical = cleanPhrase(term);
  if (key.includes("`")) throw new Error(aliasesI18n().t("vocab.alias.backticks"));
  if (heard.includes("->") || heard.includes("→") || heard.includes(",")) {
    throw new Error(aliasesI18n().t("vocab.alias.commasArrows"));
  }
  // The arrow separates the two halves of a Settings line, so a spelling
  // holding one could be saved here but never parsed back from Settings.
  if (canonical.includes("->") || canonical.includes("→")) {
    throw new Error(aliasesI18n().t("vocab.alias.termArrow"));
  }
  return { key, heard: cleanPhrase(heard), term: canonical, canonicalKey: aliasKey(canonical) };
}

// Throwing validation of one heard → term rule against the indexed records.
// The single home of the conflict rules: every rule a user adds or a stored
// file holds goes through here. When a rule clashes with several records, the
// earliest record wins, and within one record the checks run in the order
// below, so the message names the same clash as a scan in record order.
/**
 * @param {AliasIndex} index
 * @param {string} heard
 * @param {string} term
 */
function checkAliasWithIndex(index, heard, term) {
  const checked = checkPhraseInputs(heard, term);
  const { key, term: canonical, canonicalKey } = checked;
  /** @type {AliasClash | null} */
  let clash = null;
  /**
   * @param {string | undefined} owner
   * @param {number} kind
   * @param {() => string} message
   */
  const consider = (owner, kind, message) => {
    if (owner === undefined || owner === canonical) return;
    const at = index.order.get(owner) ?? Infinity;
    if (!clash || at < clash.at || (at === clash.at && kind < clash.kind)) clash = { at, kind, message };
  };
  const heardOwner = index.owned.get(key);
  consider(heardOwner, 0, () => aliasesI18n().t("vocab.alias.heardOwned", { heard: checked.heard, owner: heardOwner }));
  for (const other of index.termOwners.get(key) ?? []) {
    consider(other, 1, () =>
      aliasesI18n().t("vocab.alias.termClash", { heard: checked.heard, term: canonical, other })
    );
  }
  // The other direction: a spelling that is itself replaced would undo
  // the user's own correction the next time they say it right.
  const canonicalOwner = index.owned.get(canonicalKey);
  consider(canonicalOwner, 2, () =>
    aliasesI18n().t("vocab.alias.termReplaced", { term: canonical, owner: canonicalOwner })
  );
  // `consider` assigns clash in a closure, which tsc's narrowing can't see.
  if (clash) throw new Error(/** @type {AliasClash} */ (clash).message());
  return { key, heard: checked.heard, term: canonical };
}

// The same check against a plain list of normalized records, for callers
// adding a single rule (rememberAlias).
/**
 * @param {AliasRecord[]} records
 * @param {string} heard
 * @param {string} term
 */
function checkAlias(records, heard, term) {
  return checkAliasWithIndex(aliasIndexOf(records), heard, term);
}

// The records as stored, made valid without ever throwing: what settings.json
// holds may be hand-edited or written by another version. Invalid entries are
// dropped; a heard form claimed twice stays with the first record that has it.
// `onDrop(reason, message)` reports each dropped entry: `reason` in English for
// the log, `message` the same as a sentence for the user. Idempotent: normalizing the
// output again returns an equal value.
/**
 * @param {unknown} value
 * @param {(reason: string, message: string) => void} [onDrop]
 * @returns {AliasRecord[]}
 */
function normalizeAliases(value, onDrop = () => {}) {
  /** @type {AliasRecord[]} */
  const records = [];
  /** @type {Map<string, AliasRecord>} */
  const byTerm = new Map();
  const index = newAliasIndex();
  let count = 0;
  for (const entry of Array.isArray(value) ? value : []) {
    if (!entry || typeof entry !== "object" || phraseProblem(entry.term, "term")) {
      onDrop("an alias record without a valid spelling", aliasesI18n().t("vocab.alias.notSavedInvalid"));
      continue;
    }
    const term = cleanPhrase(entry.term);
    let record = byTerm.get(term);
    if (!record) {
      record = { term, heard: [] };
      byTerm.set(term, record);
      records.push(record);
      indexTerm(index, term);
    }
    for (const heard of Array.isArray(entry.heard) ? entry.heard : []) {
      let checked;
      try {
        checked = checkAliasWithIndex(index, heard, term);
      } catch (err) {
        onDrop(
          /** @type {Error} */ (err).message,
          aliasesI18n().t("vocab.alias.notSaved", { reason: /** @type {Error} */ (err).message })
        );
        continue;
      }
      if (index.owned.has(checked.key)) {
        const owner = index.owned.get(checked.key);
        if (owner !== term) {
          onDrop(`a heard form already owned by “${owner}”`, aliasesI18n().t("vocab.alias.notSavedOwned", { owner }));
        }
        continue;
      }
      if (count >= ALIAS_HEARD_MAX) {
        onDrop("an alias past the limit", aliasesI18n().t("vocab.alias.notSavedLimit"));
        continue;
      }
      indexHeard(index, checked.key, term);
      record.heard.push(checked.heard);
      count += 1;
    }
  }
  // A term whose heard forms were all dropped has nothing left to say, and an
  // empty record would come back as a blank line in Settings.
  return records.filter((record) => record.heard.length > 0);
}

// Flat heard → term pairs keyed by aliasKey, in stored order.
/**
 * @param {unknown} records
 * @returns {Map<string, AliasPair>}
 */
function aliasPairs(records) {
  const pairs = new Map();
  for (const record of normalizeAliases(records)) {
    for (const heard of record.heard) pairs.set(aliasKey(heard), { heard, term: record.term });
  }
  return pairs;
}

// Group pairs back into records. A pair that wouldn't survive normalization
// (a second owner, a spelling that is itself replaced, past the limit) throws
// instead of being dropped: this builds what a user is saving, never repairs
// a stored file.
/** @param {Iterable<AliasPair>} pairs */
function recordsFromPairs(pairs) {
  /** @type {Map<string, AliasRecord>} */
  const byTerm = new Map();
  for (const { heard, term } of pairs) {
    if (!byTerm.has(term)) byTerm.set(term, { term, heard: [] });
    /** @type {AliasRecord} */ (byTerm.get(term)).heard.push(heard);
  }
  // Coded as a refusal worded for the user (translated), which main's IPC
  // shows as is (main/error-text.js SHOWN_AS_THROWN).
  return normalizeAliases([...byTerm.values()], (_reason, message) => {
    throw Object.assign(new Error(message), { code: "SETTINGS_REFUSED" });
  });
}

// Merge a form's edits into what main has saved since, by intent and per heard
// form, like mergeVocabulary: a pair the form removed goes, a pair it added or
// changed comes in (the later, explicit choice of owner wins), and pairs
// another window added while the form was open stay.
/**
 * @param {unknown} baseline
 * @param {unknown} edited
 * @param {unknown} live
 */
function mergeAliases(baseline, edited, live) {
  const before = aliasPairs(baseline);
  const wanted = aliasPairs(edited);
  const current = aliasPairs(live);
  // In the form's order first, so the saved list reads like the form, then
  // what only main has.
  const result = new Map();
  for (const [key, pair] of wanted) {
    const untouched = before.get(key)?.term === pair.term;
    if (!untouched) result.set(key, pair);
    else if (current.has(key)) result.set(key, current.get(key));
  }
  for (const [key, pair] of current) {
    if (result.has(key)) continue;
    if (!wanted.has(key) && before.get(key)?.term === pair.term) continue;
    result.set(key, pair);
  }
  // A term the form added a heard form for can clash with a term that became
  // a heard form elsewhere, or the two can overflow the limit together:
  // recordsFromPairs throws then, so the save fails and live is kept intact.
  return recordsFromPairs(result.values());
}

// Add one heard → term rule (Replace & remember with "Always replace"). Throws
// a message fit for the correction window on a conflict or a full list.
/**
 * @param {unknown} records
 * @param {string} heard
 * @param {string} term
 */
function rememberAlias(records, heard, term) {
  const current = normalizeAliases(records);
  const checked = checkAlias(current, heard, term);
  const pairs = aliasPairs(current);
  if (pairs.get(checked.key)?.term === checked.term) return current;
  if (pairs.size >= ALIAS_HEARD_MAX) {
    throw new Error(aliasesI18n().t("vocab.alias.listFull"));
  }
  pairs.set(checked.key, { heard: checked.heard, term: checked.term });
  return recordsFromPairs(pairs.values());
}

// The Settings textarea: one canonical term per line, its heard forms first.
//   air heart, ear heart -> Earheart
/** @param {unknown} records */
function formatAliases(records) {
  return normalizeAliases(records)
    .map((r) => `${r.heard.join(", ")} -> ${r.term}`)
    .join("\n");
}

// Parse the textarea back into records. Throws, naming the line, on anything
// that isn't a valid rule or that would give one heard form two owners: an
// alias is never dropped behind the user's back.
/**
 * @param {unknown} text
 * @returns {AliasRecord[]}
 */
function parseAliases(text) {
  /** @type {AliasRecord[]} */
  const records = [];
  /** @type {Map<string, AliasRecord>} */
  const byTerm = new Map();
  const index = newAliasIndex();
  /** @type {Map<AliasRecord, Set<string>>} */
  const recordKeys = new Map();
  let count = 0;
  const lines = String(text).split("\n");
  lines.forEach((line, lineIndex) => {
    if (!line.trim()) return;
    const { t } = aliasesI18n();
    const line1 = String(lineIndex + 1);
    const parts = line.split(/->|→/);
    if (parts.length !== 2) throw new Error(t("vocab.alias.lineFormat", { line: line1 }));
    const term = parts[1];
    const heardList = parts[0].split(",").filter((h) => h.trim());
    if (heardList.length === 0) throw new Error(t("vocab.alias.lineNoHeard", { line: line1 }));
    const cleanTerm = cleanPhrase(term);
    let record = byTerm.get(cleanTerm);
    for (const heard of heardList) {
      let checked;
      try {
        checked = checkAliasWithIndex(index, heard, term);
      } catch (err) {
        throw new Error(t("vocab.alias.lineProblem", { line: line1, message: /** @type {Error} */ (err).message }));
      }
      if (!record) {
        record = { term: checked.term, heard: [] };
        records.push(record);
        byTerm.set(checked.term, record);
        recordKeys.set(record, new Set());
        indexTerm(index, checked.term);
      }
      const seen = /** @type {Set<string>} */ (recordKeys.get(record));
      if (!seen.has(checked.key)) {
        seen.add(checked.key);
        indexHeard(index, checked.key, checked.term);
        record.heard.push(checked.heard);
        count += 1;
      }
    }
  });
  if (count > ALIAS_HEARD_MAX) throw new Error(aliasesI18n().t("vocab.alias.tooMany", { max: ALIAS_HEARD_MAX }));
  return records;
}

// Canonical terms, for the cleanup prompt's preferred-vocabulary block.
/** @param {unknown} records */
function aliasTerms(records) {
  return normalizeAliases(records).map((r) => r.term);
}

const WORD = "[\\p{L}\\p{M}\\p{N}_]";
// Spans no alias may touch: fenced and inline code, URLs, and tokens that
// look like paths (anything with a slash or backslash, or starting with ~).
// Inline code follows CommonMark: a run of N backticks closes only at the
// next run of exactly N, so ``a `b` c`` is one span.
const PROTECTED =
  /```[\s\S]*?(?:```|$)|(?<!`)(`{1,2})(?!`)[^\n]*?(?<!`)\1(?!`)|\b[a-z][a-z0-9+.-]*:\/\/\S+|\bwww\.\S+|[^\s`]*[\\/][^\s`]*|~[^\s`]*/giu;

/** @param {string} text */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const MATCHER_CACHE_MAX = 8;
/** @typedef {{ ordered: AliasPair[], pattern: RegExp }} AliasMatcher */
/** @type {Map<string, AliasMatcher | null>} */
const matcherCache = new Map();

/**
 * @param {unknown} records
 * @returns {AliasMatcher | null}
 */
function compileAliasMatcher(records) {
  let cacheKey = null;
  try {
    cacheKey = JSON.stringify(records);
  } catch {
    cacheKey = null;
  }
  if (cacheKey !== null && matcherCache.has(cacheKey)) {
    const cached = /** @type {AliasMatcher | null} */ (matcherCache.get(cacheKey));
    // Refresh insertion order for LRU eviction.
    matcherCache.delete(cacheKey);
    matcherCache.set(cacheKey, cached);
    return cached;
  }
  const pairs = [...aliasPairs(records).values()];
  if (pairs.length === 0) {
    if (cacheKey !== null) {
      if (matcherCache.size >= MATCHER_CACHE_MAX)
        matcherCache.delete(/** @type {string} */ (matcherCache.keys().next().value));
      matcherCache.set(cacheKey, null);
    }
    return null;
  }
  // One capture group per heard form, longest first: the group that matched
  // names the term, so lookup can't disagree with the matcher's own folding.
  const ordered = [...pairs].sort(
    (a, b) => b.heard.length - a.heard.length || (a.heard < b.heard ? -1 : a.heard > b.heard ? 1 : 0)
  );
  const alternatives = ordered.map((p) => `(${p.heard.split(" ").map(escapeRegExp).join("\\s+")})`);
  const compiled = {
    ordered,
    pattern: new RegExp(`(?<!${WORD})(?:${alternatives.join("|")})(?!${WORD})`, "giu"),
  };
  if (cacheKey !== null) {
    if (matcherCache.size >= MATCHER_CACHE_MAX)
      matcherCache.delete(/** @type {string} */ (matcherCache.keys().next().value));
    matcherCache.set(cacheKey, compiled);
  }
  return compiled;
}

// Replace every heard form in `text` with its canonical term. Pure and total:
// any string in, a string out; anything that isn't one comes back unchanged.
/**
 * @param {string} text
 * @param {unknown} records
 * @returns {string}
 */
function applyAliases(text, records) {
  if (typeof text !== "string" || !text || !Array.isArray(records) || records.length === 0) return text;
  const matcher = compileAliasMatcher(records);
  if (!matcher) return text;
  const { ordered, pattern } = matcher;
  const source = text.normalize("NFC");
  const matches = [];
  for (const m of source.matchAll(pattern)) matches.push(m);
  if (matches.length === 0) return text;
  const guarded = [];
  for (const m of source.matchAll(PROTECTED)) {
    if (m[0]) guarded.push([m.index, m.index + m[0].length]);
  }
  let replaced = false;
  let out = "";
  let last = 0;
  for (const m of matches) {
    const start = m.index;
    const end = start + m[0].length;
    if (guarded.some(([a, b]) => start < b && end > a)) continue;
    let term = "";
    for (let i = 1; i < m.length; i++) {
      if (m[i] !== undefined) {
        term = ordered[i - 1].term;
        break;
      }
    }
    if (term !== m[0]) replaced = true;
    out += source.slice(last, start) + term;
    last = end;
  }
  out += source.slice(last);
  return replaced ? out : text;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    ALIAS_TEXT_MAX,
    ALIAS_HEARD_MAX,
    aliasKey,
    normalizeAliases,
    mergeAliases,
    rememberAlias,
    formatAliases,
    parseAliases,
    aliasTerms,
    applyAliases,
  };
}
