// Pure helper for the overlay's two-layer live transcript: given the latest raw
// and cleaned partial transcripts, work out what to paint on each layer.
//
// The cleaned text is authoritative for whatever it covers; the raw "tail" is
// the words heard since cleanup last ran — what's been spoken but not yet
// cleaned — shown faintly after the cleaned line.
//
// We can't align the two by literal prefix or by word count: cleanup fixes
// capitalization and punctuation AND removes filler words / false starts, so the
// cleaned text is neither a character-prefix of the raw text nor the same length.
// A plain word-count offset would re-show words the cleaned line already covers
// whenever cleanup dropped a filler word ("um the the quick" → clean "The quick"
// → a count offset of 2 would wrongly tail "the quick" again).
//
// Instead we ANCHOR on the cleaned line's last content word: find where that word
// last appears in the raw token stream and tail from just after it. Matching by
// content (normalized to lowercase, punctuation stripped) survives cleanup's
// capitalization/punctuation edits and filler removal. If the anchor isn't found
// (cleanup reworded the ending) we show the cleaned line alone rather than guess.
// If cleanup hasn't run yet, the whole raw text is the tail.
//
// Loaded as a plain <script> in the overlay (exposing `reconcileTranscript` as a
// global) and required directly in unit tests; the module.exports guard lets the
// same file serve both without a bundler.

// Lowercase, strip surrounding punctuation, for content comparison.
/** @param {string} s */
function normToken(s) {
  return s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/**
 * @param {string | null | undefined} rawText the raw partial transcript
 * @param {string | null | undefined} cleanText the cleaned-up prefix, if cleanup has run
 */
function reconcileTranscript(rawText, cleanText) {
  const raw = (rawText || "").trim();
  const clean = (cleanText || "").trim();

  if (!clean) return { clean, tail: raw, hasText: Boolean(raw) };

  // Match the last occurrence so a repeated word can't anchor the tail too early.
  const anchor = clean.split(/\s+/).map(normToken).findLast(Boolean);
  const words = raw.split(/\s+/);
  const index = anchor ? words.map(normToken).lastIndexOf(anchor) : -1;
  const tail = index >= 0 && index < words.length - 1 ? ` ${words.slice(index + 1).join(" ")}` : "";
  return { clean, tail, hasText: true };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { reconcileTranscript };
}
