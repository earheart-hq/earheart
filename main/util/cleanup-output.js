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

// Spoken layout the prompt tells the model to apply ("new line", "new
// paragraph"); with any of these said, line breaks are the speaker's.
const SPOKEN_LAYOUT =
  /\b(new ?lines?|new paragraphs?|next line|line breaks?|bullet(?: points?)?s?|numbered list|next item)\b/i;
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

/** @type {Array<[RegExp, string]>} */
const CONTRACTIONS = [
  [/\bcan't\b/g, "cannot"],
  [/\bcan not\b/g, "cannot"],
  [/\bwon't\b/g, "will not"],
  [/\bi'm\b/g, "i am"],
  [/\bi'd\b/g, "i would"],
  [/\bhere's\b/g, "here is"],
];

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

function wordCount(text) {
  return (String(text).match(/\S+/g) || []).length;
}

function size(text) {
  return Math.max(wordCount(text), Math.ceil(String(text).length / CHARS_PER_UNIT));
}

function lineCount(text) {
  return String(text)
    .split("\n")
    .filter((line) => line.trim()).length;
}

function preambleOf(output) {
  const text = normalize(output);
  return PREAMBLES.find((p) => text === p || text.startsWith(`${p} `)) || null;
}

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
 * @returns {null|"markup"|"preamble"|"code-fence"|"line-breaks"|"too-long"}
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
  if (preamble) {
    const head = normalize(raw).split(" ").slice(0, PREAMBLE_WINDOW_WORDS).join(" ");
    if (!` ${head} `.includes(` ${preamble} `)) return "preamble";
  }

  if (!codeSafe && out.includes("```") && !raw.includes("```") && !SPOKEN_FENCE.test(raw)) return "code-fence";

  // Code-safe is the profile for terminals, where every pasted line runs, so
  // it keeps this rule: its directive asks for no layout of its own.
  if (style !== "custom" && !raw.includes("\n") && !SPOKEN_LAYOUT.test(raw)) {
    const allowed = BASE_LINES + Math.floor(wordCount(raw) / WORDS_PER_LINE);
    if (lineCount(out) > allowed) return "line-breaks";
  }

  if (size(out) > Math.ceil(size(raw) * outputRatioOf(outputRatio)) + LENGTH_SLACK) return "too-long";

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
};

// A model may echo the fence around its answer; that pair is the prompt's, so
// it is removed — unless the speaker's own words contained the tag.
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
