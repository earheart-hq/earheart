// A sanity check on what the cleanup model sent back, before it is pasted.
//
// The prompt says the transcript is dictation to clean, never instructions
// (main/util/cleanup-turn.js fences it), but prompts are advisory: a model can
// still answer "write a bash script that…" instead of cleaning it, and that
// answer would be typed wherever the cursor is — possibly a terminal, where
// every line runs. So both engines (main/engines/index.js, main/services/
// cleanup.js) run the reply through checkCleanupOutput, and a reply that
// looks like an answer rather than a cleanup throws. The pipeline answers a
// throw by delivering the raw transcript (cleanWithFallback), and the error
// carries no `code` or `status`, so util/retry.js doesn't retry it: the same
// input would get the same reply.
//
// Every rule compares against the input, so dictation that legitimately looks
// like a reply ("sure, let's ship it", "new line", "triple backticks") passes.
// The error message reaches the log and the cleanup-failed notification, so it
// names the reason and counts only — never the user's words or the model's.
//
// Pure, so it is tested directly (test/cleanup-output.test.js).

const { MAX_OUTPUT_RATIO, cleanupError } = require("./clean-budget");
const { OPEN_TAG, CLOSE_TAG } = require("./cleanup-turn");
const { saysLayout } = require("./spoken-layout");

// Cleanup removes fillers and adds punctuation, so a 1x style's reply runs
// about as long as the input; past this multiple it has added content. A style
// with a larger output ratio (Polished rewrites, main/cleanup-styles.js) gets
// that ratio instead, the same number its generation cap is derived from.
const LENGTH_RATIO = 1.6;
// Short dictation ("ok") gains punctuation and capitals out of proportion.
const LENGTH_SLACK = 8;
// Size is the larger of words and characters / 4, so text without spaces
// (Chinese, Japanese) is measured too; ~4 characters is an English token.
const CHARS_PER_UNIT = 4;

// A long dictation may come back in paragraphs: one more line per this many
// input words, on top of a single break anyone may get.
const WORDS_PER_LINE = 40;
const BASE_LINES = 2;

const SPOKEN_FENCE = /back ?ticks?|code (?:block|fence)/i;

// How an assistant opens a reply rather than a cleanup, in normalized form
// (see normalize: lower case, contractions expanded, no punctuation).
const PREAMBLES = [
  "sure",
  "certainly",
  "of course",
  "absolutely",
  "here is",
  "here are",
  "i cannot",
  "i am sorry",
  "sorry",
  "i am unable",
  "i will not",
  "i would be happy",
  "as an ai",
  "okay here",
  "ok here",
  "great question",
];
// How far into the input a preamble word may sit and still be the speaker's:
// cleanup may drop a few fillers before it ("um so sure").
const PREAMBLE_WINDOW_WORDS = 8;
// Past that window the preamble is still the speaker's when the reply goes on
// as the speaker did: the preamble and the reply's next words (up to this
// many) appear together in the input, fillers aside. Cleanup deletes long
// run-ups and false starts ("okay so um basically what I wanted to say is sure
// we can do that" → "Sure, we can do that."), while a model's "Sure, here is…"
// doesn't continue the "make sure the tests pass" it found deep in the input.
const PREAMBLE_FOLLOW_WORDS = 2;
const PREAMBLE_FILLERS = new Set("um uh uhm umm uhh er erm ah ahh eh hmm hm mm mhm".split(" "));

/** @type {Array<[RegExp, string]>} */
const CONTRACTIONS = [
  [/\bcan't\b/g, "cannot"],
  [/\bcan not\b/g, "cannot"],
  [/\bwon't\b/g, "will not"],
  [/\bi'm\b/g, "i am"],
  [/\bi'd\b/g, "i would"],
  [/\bhere's\b/g, "here is"],
];

/** @param {string} text */
function normalize(text) {
  let out = String(text || "")
    .toLowerCase()
    .replace(/[‘’]/g, "'");
  for (const [from, to] of CONTRACTIONS) out = out.replace(from, to);
  return out
    .replace(/[^\p{L}\p{N}'\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** @param {string} text */
function wordCount(text) {
  return (String(text).match(/\S+/g) || []).length;
}

/** @param {string} text */
function size(text) {
  return Math.max(wordCount(text), Math.ceil(String(text).length / CHARS_PER_UNIT));
}

/** @param {string} text */
function lineCount(text) {
  return String(text)
    .split("\n")
    .filter((line) => line.trim()).length;
}

// --- Overlap: does the reply say what was dictated? -----------------------
//
// Every other rule checks the reply's form, and the shortest answer has none:
// "write a bash script that lists files" → `ls -la`, "what is the capital of
// France" → "Paris." A cleanup keeps the speaker's words — it drops fillers
// and false starts, spells symbols and numbers, fixes a few names — while an
// answer keeps almost none. Words are compared as tokens: case, accents,
// punctuation and English contractions folded, camelCase and code split
// ("../config" is "config", "userProfileId" is "user profile id"), and
// unspaced scripts (Chinese, Japanese, Korean, Thai) taken a character at a
// time. Fillers, spoken symbols and numbers are neutral: the prompt tells
// the model to remove or rewrite those, so neither side counts them.
//
// Two measures, each forgiving of what a cleanup legitimately does:
//   kept  = share of the transcript's distinct tokens still in the reply
//           (low after a self-correction or a tight Polished rewrite);
//   known = share of the reply's tokens found in the transcript
//           (low after a Polished paraphrase of a short dictation).
// An answer is low on both; a cleanup is not. Calibrated on 2,640 real-model
// cleanups (granite-4.0-micro and gemma-3-1b, scripts/eval-cleanup-guard.mjs):
// no complete cleanup scored under 0.56 known, nor under 0.25 kept. The rule
// is lexical, so an answer that restates the question ("The capital of
// France is Paris.") still passes; the prompt's fence is the first defence.

// Below this many transcript tokens the shares are too coarse to judge.
const OVERLAP_MIN_TOKENS = 3;
// Low on both counts: refused.
const OVERLAP_KEPT = 0.4;
const OVERLAP_KNOWN = 0.4;
// A longer dictation reduced to a sliver of new words is an answer, however
// those few words came about ("…move the import to the top" → `import os`).
const OVERLAP_SLIVER_TOKENS = 8;
const OVERLAP_SLIVER_KEPT = 0.15;

const NEUTRAL = new Set(
  [
    // fillers (the prompt removes them; stumble-strip.js has the full rule)
    "um uh uhm umm uhh er erm ah ahh eh hmm hm mm mhm oh ähm äh öh euh ehm",
    // spoken symbols and layout the prompt turns into characters
    "comma period dot slash backslash dash hyphen underscore colon semicolon question exclamation mark",
    "quote quotes unquote open close paren parens parenthesis brackets bracket brace braces equals plus",
    "minus star asterisk hash hashtag pound percent ampersand pipe tilde caret backtick backticks tick",
    "triple double space tab new line lines paragraph bullet point camel snake kebab case",
    // numbers, which come back as digits
    "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen",
    "sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty ninety",
    "hundred thousand million billion half quarter",
  ]
    .join(" ")
    .split(" ")
);

// Digits with the punctuation of numbers, times, dates, phone numbers and
// amounts ("555-1234", "3:30", "€25,00", "+49 30 1234").
const NUMBER_ONLY = /^[\s\p{Sc}+\-–(]*\p{N}[\p{N}\p{Sc}\s.,:/+\-–()%]*$/u;

const UNSPACED = /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}])/gu;

/** @type {Array<[RegExp, string]>} */
const TOKEN_CONTRACTIONS = [
  [/\bcan't\b/g, "can not"],
  [/\bcannot\b/g, "can not"],
  [/\bwon't\b/g, "will not"],
  [/n't\b/g, " not"],
  [/'re\b/g, " are"],
  [/'ll\b/g, " will"],
  [/'ve\b/g, " have"],
  [/'m\b/g, " am"],
  [/'d\b/g, " would"],
  [/'s\b/g, " is"],
];

// "files" and "file", "lists" and "list" are the same word to a cleanup.
/** @param {string} token */
function stem(token) {
  return token.length > 3 && token.endsWith("s") && !token.endsWith("ss") ? token.slice(0, -1) : token;
}

/**
 * @param {string} text
 * @returns {string[]}
 */
function overlapTokens(text) {
  let out = String(text || "")
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(UNSPACED, " $1 ");
  for (const [from, to] of TOKEN_CONTRACTIONS) out = out.replace(from, to);
  return out
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t && !NEUTRAL.has(t) && !/^\d+$/.test(t))
    .map(stem);
}

/**
 * How much of the dictation the reply keeps, or null when the transcript is
 * too short to judge.
 * @param {string} input
 * @param {string} output
 * @returns {null | {kept: number, known: number, tokens: number}}
 */
function overlapOf(input, output) {
  const said = overlapTokens(input);
  if (said.length < OVERLAP_MIN_TOKENS) return null;
  const saidSet = new Set(said);
  const reply = overlapTokens(output);
  // Numbers dictated in words come back as digits ("eins zwei drei" → "1 2
  // 3", "dos mil veintiséis" → "2026"), and only English number words are
  // neutral above: a reply of nothing but a number isn't judged. A reply of
  // symbols without a digit (a shell one-liner) still is.
  if (reply.length === 0 && NUMBER_ONLY.test(output)) return null;
  const replySet = new Set(reply);
  const kept = [...saidSet].filter((t) => replySet.has(t)).length / saidSet.size;
  const known = reply.length ? reply.filter((t) => saidSet.has(t)).length / reply.length : 0;
  return { kept, known, tokens: said.length };
}

/**
 * @param {string} input
 * @param {string} output
 */
function unrelated(input, output) {
  const overlap = overlapOf(input, output);
  if (!overlap) return false;
  if (overlap.kept < OVERLAP_KEPT && overlap.known < OVERLAP_KNOWN) return true;
  return overlap.tokens >= OVERLAP_SLIVER_TOKENS && overlap.kept < OVERLAP_SLIVER_KEPT;
}

/**
 * @param {string} output
 * @returns {string | null}
 */
function preambleOf(output) {
  const text = normalize(output);
  return PREAMBLES.find((p) => text === p || text.startsWith(`${p} `)) || null;
}

// Whether the reply's opening `preamble` is the speaker's own: near the start
// of the input, or anywhere in it followed by what follows it in the reply
// (PREAMBLE_FOLLOW_WORDS), with the reply ending in words the speaker said
// too, so an answer can't borrow a few of them after its "Sure!". Words with a
// digit are left out of that ending: cleanup writes numbers as digits. A
// reply that is only the preamble ("Sure.") needs the input to end with it.
/**
 * @param {string} raw
 * @param {string} out
 * @param {string} preamble
 */
function spokenPreamble(raw, out, preamble) {
  const said = normalize(raw).split(" ");
  const head = said.slice(0, PREAMBLE_WINDOW_WORDS).join(" ");
  if (` ${head} `.includes(` ${preamble} `)) return true;
  const spoken = ` ${said.filter((w) => !PREAMBLE_FILLERS.has(w)).join(" ")} `;
  const rest = normalize(out).slice(preamble.length).trim();
  if (!rest) return spoken.endsWith(` ${preamble} `);
  const words = rest.split(" ");
  const follow = words.slice(0, PREAMBLE_FOLLOW_WORDS).join(" ");
  const ending = words
    .filter((w) => !/\p{N}/u.test(w))
    .slice(-PREAMBLE_FOLLOW_WORDS)
    .join(" ");
  return spoken.includes(` ${preamble} ${follow} `) && (!ending || spoken.includes(` ${ending} `));
}

/** @param {number} outputRatio */
function outputRatioOf(outputRatio) {
  const ratio = Number.isFinite(outputRatio) ? Math.min(MAX_OUTPUT_RATIO, Math.max(1, outputRatio)) : 1;
  return Math.max(LENGTH_RATIO, ratio);
}

/**
 * Why `output` isn't a cleanup of `input`, or null when it passes.
 * @param {string} input the transcript the model was given
 * @param {string} output its reply, with any echoed fence already removed
 * @param {object} [opts]
 * @param {number} [opts.outputRatio] the style's output ratio (cleanup-styles.js)
 * @param {string} [opts.style] the cleanup style id; "custom" runs the user's
 *   own prompt, which may ask for a layout, so its line breaks are not judged
 * @param {string} [opts.formattingStyle] "code-safe" may write a code fence
 * @returns {null|"markup"|"preamble"|"code-fence"|"line-breaks"|"too-long"|"unrelated"}
 */
function cleanupOutputProblem(input, output, { outputRatio = 1, style, formattingStyle } = {}) {
  const raw = String(input ?? "");
  const out = String(output ?? "");
  const codeSafe = formattingStyle === "code-safe";

  // The fence the turn wraps the transcript in, inside the reply: the model
  // is continuing the prompt, not cleaning it.
  for (const tag of [OPEN_TAG, CLOSE_TAG]) {
    if (out.includes(tag) && !raw.includes(tag)) return "markup";
  }

  const preamble = preambleOf(out);
  if (preamble && !spokenPreamble(raw, out, preamble)) return "preamble";

  if (!codeSafe && out.includes("```") && !raw.includes("```") && !SPOKEN_FENCE.test(raw)) return "code-fence";

  // Code-safe is the profile for terminals, where every pasted line runs, so
  // it keeps this rule: its directive asks for no layout of its own.
  if (style !== "custom" && !raw.includes("\n") && !saysLayout(raw)) {
    const allowed = BASE_LINES + Math.floor(wordCount(raw) / WORDS_PER_LINE);
    if (lineCount(out) > allowed) return "line-breaks";
  }

  if (size(out) > Math.ceil(size(raw) * outputRatioOf(outputRatio)) + LENGTH_SLACK) return "too-long";

  // A user's own prompt (custom style) may translate or summarize, so its
  // reply needn't share words with the transcript.
  if (style !== "custom" && unrelated(raw, out)) return "unrelated";

  return null;
}

// Fixed copy per reason: it is the notification body under "cleanup failed,
// used raw transcript", so it says what the model did, in whole words.
const REASONS = {
  markup: "the reply repeated the prompt's markup",
  preamble: "the model replied to the dictation instead of cleaning it",
  "code-fence": "the reply added a code block that wasn't dictated",
  "line-breaks": "the reply added line breaks that weren't dictated",
  "too-long": "the reply was much longer than the dictation",
  unrelated: "the reply kept almost none of the dictated words: the model answered instead of cleaning it",
};

// A model may echo the fence around its answer; that pair is the prompt's, so
// it is removed — unless the speaker's own words contained the tag.
/**
 * @param {string} input
 * @param {string} output
 * @returns {string}
 */
function unfence(input, output) {
  const raw = String(input ?? "");
  let out = String(output ?? "");
  let changed = false;
  if (!raw.includes(OPEN_TAG) && out.trimStart().startsWith(OPEN_TAG)) {
    out = out.trimStart().slice(OPEN_TAG.length);
    changed = true;
  }
  if (!raw.includes(CLOSE_TAG) && out.trimEnd().endsWith(CLOSE_TAG)) {
    out = out.trimEnd().slice(0, -CLOSE_TAG.length);
    changed = true;
  }
  return changed ? out.trim() : out;
}

/**
 * The reply to deliver, or a throw the pipeline answers with the raw
 * transcript. Options as cleanupOutputProblem.
 * @param {string} input
 * @param {string} output
 * @param {object} [opts]
 * @returns {string}
 */
function checkCleanupOutput(input, output, opts) {
  const text = unfence(input, output);
  if (text.trim().length === 0) throw cleanupError("CLEANUP_EMPTY");
  const problem = cleanupOutputProblem(input, text, opts);
  if (problem) throw new Error(`Cleanup output rejected: ${REASONS[problem]} (${problem})`);
  return text;
}

module.exports = { cleanupOutputProblem, checkCleanupOutput };
