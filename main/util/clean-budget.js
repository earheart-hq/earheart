// How much model context one cleanup turn needs, and what to say when it
// doesn't fit.
//
// A cleanup turn holds three things in the context AT ONCE: the rules prompt,
// the transcript (embedded in that same prompt), and the generated output —
// which runs about as long as the transcript again, because cleanup rewrites it
// end to end and the prompt forbids the result from being longer than the
// input. So the need is prompt + transcript + a little slack, and it grows at
// twice the rate of the dictation.
//
// A style can allow more output than that: Polished rewrites freely and may
// come out longer, so its style sets an output ratio (main/cleanup-styles.js)
// and the output budget is the transcript times that ratio, never more than
// MAX_OUTPUT_RATIO. The context need and the generation cap both take it, so
// they stay derived from the same numbers.
//
// Getting this wrong is not a graceful failure: llama.cpp answers an overflow
// by shifting the context, which drops the OLDEST tokens — the start of the
// dictation — and returns a cleaned transcript missing words with nothing
// reported. Refusing the turn instead is what keeps the raw transcript, and
// with it the user's words.
//
// Pure arithmetic, kept here rather than in the engine worker so it can be
// tested directly, without a model: engine-worker.js runs inside an Electron
// utilityProcess and binds `process.parentPort` at module scope, so its tests
// (test/cleanup-worker.test.js) have to fake that port and node-llama-cpp.

// Slack for the chat template's own wrapper tokens on top of prompt + output.
const CLEAN_CONTEXT_SLACK_TOKENS = 64;

// The most output a style may ask for, as a multiple of the transcript: every
// extra multiple is that much more KV cache on a long dictation.
const MAX_OUTPUT_RATIO = 2;

/**
 * Output tokens one cleanup turn may generate before the slack: the
 * transcript times the style's output ratio. Anything but a finite ratio is
 * 1; the ratio is clamped to [1, MAX_OUTPUT_RATIO].
 * @param {number} transcriptTokens tokens in the transcript alone
 * @param {number} [outputRatio] the style's output ratio
 * @returns {number}
 */
function cleanOutputTokens(transcriptTokens, outputRatio = 1) {
  const ratio = Number.isFinite(outputRatio) ? Math.min(MAX_OUTPUT_RATIO, Math.max(1, outputRatio)) : 1;
  return Math.ceil(transcriptTokens * ratio);
}

/**
 * Context tokens one cleanup turn needs.
 * @param {number} promptTokens tokens in the full user turn (rules + transcript)
 * @param {number} transcriptTokens tokens in the transcript alone — the output budget
 * @param {number} [outputRatio] the style's output ratio (cleanOutputTokens)
 * @returns {number}
 */
function cleanContextNeed(promptTokens, transcriptTokens, outputRatio = 1) {
  return promptTokens + cleanOutputTokens(transcriptTokens, outputRatio) + CLEAN_CONTEXT_SLACK_TOKENS;
}

/**
 * The generation cap for one cleanup turn — exactly the output the context
 * above was sized to hold, and not a token more.
 *
 * Two things make this worth capping. Small models loop: Gemma 1B on a
 * 150-word dictation re-emitted its last two sentences over and over, and with
 * nothing to stop it, it ran until the context filled — minutes of compute for
 * a result that repeats itself. And the generation that overruns is the one
 * that triggers the context shift this module exists to prevent, silently
 * costing the user the start of their dictation.
 *
 * Deriving the cap from the same numbers as cleanContextNeed makes the overrun
 * arrive as an explicit stop (the maxTokens stop reason in
 * main/engines/engine-worker.js clean) rather than as quiet truncation, and the
 * caller answers it by keeping the raw transcript.
 * @param {number} transcriptTokens tokens in the transcript alone
 * @param {number} [outputRatio] the style's output ratio (cleanOutputTokens)
 * @returns {number}
 */
function cleanMaxTokens(transcriptTokens, outputRatio = 1) {
  return cleanOutputTokens(transcriptTokens, outputRatio) + CLEAN_CONTEXT_SLACK_TOKENS;
}

// A remote server's tokenizer is unknown, so its cap is sized from an estimate
// of the transcript that errs high: the larger of the words at TOKENS_PER_WORD
// and a token per REMOTE_CHARS_PER_TOKEN characters (text without spaces, code).
// An undersized cap is the costly mistake: the reply stops at it and the
// client delivers the raw transcript (finish_reason "length" in
// main/services/cleanup.js).
const REMOTE_CHARS_PER_TOKEN = 3;
// Remote models may reason before answering (main/services/cleanup.js strips
// the <think> block), and those tokens count against the same cap. The built-in
// engine turns reasoning off (cleanupChatWrapperOptions); a server can't be
// asked to, so it gets this much on top.
const REMOTE_REASONING_TOKENS = 1024;
// A model known to reason (a reply showed reasoning, or its server asked for
// `max_completion_tokens`, which counts reasoning; main/services/token-cap.js)
// gets this instead. 1024 is routinely spent on thinking alone, which ended
// every such cleanup at the cap; OpenAI's guidance for its reasoning models is
// to leave about 25,000 tokens for reasoning and output. Still a bound: a
// model that loops stops here, not at the end of its context.
const REMOTE_REASONING_MODEL_TOKENS = 25000;

/**
 * The `max_tokens` a remote cleanup request sends: the built-in engine's cap
 * (cleanMaxTokens) for an estimate of the transcript's tokens, plus room for
 * reasoning, more of it for a model known to reason. It bounds what a model
 * that loops or answers the dictation can generate; the reply itself is still
 * checked (main/util/cleanup-output.js).
 * @param {string} transcript
 * @param {number} [outputRatio] the style's output ratio (cleanOutputTokens)
 * @param {{reasoning?: boolean}} [opts] whether the model is known to reason
 * @returns {number}
 */
function remoteCleanMaxTokens(transcript, outputRatio = 1, { reasoning = false } = {}) {
  const text = String(transcript || "");
  const words = (text.match(/\S+/g) || []).length;
  const estimate = Math.max(Math.ceil(words * TOKENS_PER_WORD), Math.ceil(text.length / REMOTE_CHARS_PER_TOKEN));
  const reasoningRoom = reasoning ? REMOTE_REASONING_MODEL_TOKENS : REMOTE_REASONING_TOKENS;
  return cleanMaxTokens(estimate, outputRatio) + reasoningRoom;
}

/**
 * A turn that doesn't fit: its code, the numbers that explain it, and the
 * English message. One place decides which case it is, so the code, the
 * numbers and the wording can't drift apart. It reaches the user (the body of
 * the cleanup-failed notification, keyed by code in error-text.js, in the UI
 * language), so it says what happened in whole words. When the instructions
 * (rules, style, dictionary) outgrow the allowance an ordinary prompt gets,
 * they are the part the user can change, so it names them (#297).
 * @param {number} needed
 * @param {number} available
 * @param {number} [instructionTokens] tokens in the instructions alone
 * @returns {{ code: "CLEANUP_INSTRUCTIONS_TOO_LONG" | "CLEANUP_TOO_LONG", params: Record<string, number>, message: string }}
 */
function cleanBudget(needed, available, instructionTokens = 0) {
  // Blame the instructions only when they are why it overflowed: with them at
  // the allowance, the turn would have fit.
  const overAllowance = instructionTokens - CLEAN_PROMPT_TOKENS;
  if (overAllowance > 0 && needed - overAllowance <= available) {
    return {
      code: "CLEANUP_INSTRUCTIONS_TOO_LONG",
      params: { needed, available, instructions: instructionTokens },
      message:
        `Cleanup instructions and dictionary too long to clean up this transcript ` +
        `(needs ~${needed} tokens of context, have ${available}; the instructions and dictionary ` +
        `use ~${instructionTokens}). Remove dictionary words or shorten the custom prompt.`,
    };
  }
  return {
    code: "CLEANUP_TOO_LONG",
    params: { needed, available },
    message: `Transcript too long to clean up in one pass (needs ~${needed} tokens of context, have ${available})`,
  };
}

/**
 * The English message for a turn that doesn't fit (cleanBudget).
 * @param {number} needed
 * @param {number} available
 * @param {number} [instructionTokens]
 * @returns {string}
 */
function cleanBudgetMessage(needed, available, instructionTokens = 0) {
  return cleanBudget(needed, available, instructionTokens).message;
}

/**
 * The error for a turn that doesn't fit: the message, plus the `code` and
 * `params` the engine worker carries across its process boundary (an `i18n`
 * property wouldn't survive it).
 * @param {number} needed
 * @param {number} available
 * @param {number} [instructionTokens]
 * @returns {Error & { code: string, params: Record<string, number> }}
 */
function cleanBudgetError(needed, available, instructionTokens = 0) {
  const { code, params, message } = cleanBudget(needed, available, instructionTokens);
  return Object.assign(new Error(message), { code, params });
}

// Reaches the user the same way — it is the body of the cleanup-failed
// notification — so it says what happened rather than naming a token count. The
// title already says the raw transcript was used; repeating it here doubled it.
const CLEAN_RUNAWAY_MESSAGE = "Cleanup reached its output token limit before finishing";
const CLEAN_EMPTY_MESSAGE = "Cleanup returned no usable text";
const CLEANUP_MESSAGES = {
  CLEANUP_RUNAWAY: CLEAN_RUNAWAY_MESSAGE,
  CLEANUP_EMPTY: CLEAN_EMPTY_MESSAGE,
};

/**
 * A cleanup that ran but gave nothing to deliver, coded so callers (and
 * error-text.js) classify it by code, never by its English message.
 * @param {"CLEANUP_RUNAWAY" | "CLEANUP_EMPTY"} code
 * @returns {Error & { code: string }}
 */
function cleanupError(code) {
  return Object.assign(new Error(CLEANUP_MESSAGES[code]), { code });
}

// Sizing the context from the dictation cap. The floor is what an ordinary
// dictation needs; the ceiling is where the KV cache stops being worth it (a
// context costs memory for every dictation, including the short ones). Past the
// ceiling the budget check refuses the turn and the raw transcript is delivered
// — correct, just not cleaned.
const CLEAN_CONTEXT_MIN = 4096;
const CLEAN_CONTEXT_MAX = 16384;
// Dictation is speech, not prose: ~150 words a minute, and Gemma spends a bit
// over a token a word. Both are deliberately generous — under-sizing costs the
// user their cleanup, over-sizing costs some memory.
const WORDS_PER_SECOND = 2.5;
const TOKENS_PER_WORD = 1.35;
// The allowance for the instructions — rules prompt, style directive and a
// dictionary — when their real size isn't known yet (main has no tokenizer).
// The worker measures the real ones and grows the context past this when a
// dictionary or custom prompt needs it (cleanContextSize, #297).
const CLEAN_PROMPT_TOKENS = 700;

/**
 * The longest transcript, in tokens, a user who may dictate for
 * `maxRecordingSeconds` can produce.
 * @param {number} maxRecordingSeconds `audio.maxRecordingSeconds`
 * @returns {number}
 */
function cleanTranscriptBudget(maxRecordingSeconds) {
  const seconds = Number.isFinite(maxRecordingSeconds) ? Math.max(0, maxRecordingSeconds) : 0;
  return Math.ceil(seconds * WORDS_PER_SECOND * TOKENS_PER_WORD);
}

/**
 * Context size for instructions of `instructionTokens` and a transcript of up
 * to `transcriptTokens`. Doubling steps rather than an exact fit: llama.cpp
 * allocates the KV cache from this, and a handful of sizes keeps that
 * allocation predictable.
 * @param {number} instructionTokens tokens in the instructions alone
 * @param {number} transcriptTokens the transcript budget
 * @param {number} [outputRatio] the style's output ratio (cleanOutputTokens)
 * @returns {number} tokens, within [CLEAN_CONTEXT_MIN, CLEAN_CONTEXT_MAX]
 */
function cleanContextSize(instructionTokens, transcriptTokens, outputRatio = 1) {
  const needed = cleanContextNeed(instructionTokens + transcriptTokens, transcriptTokens, outputRatio);
  let size = CLEAN_CONTEXT_MIN;
  while (size < needed && size < CLEAN_CONTEXT_MAX) size *= 2;
  return size;
}

/**
 * Context size for a user who may dictate for `maxRecordingSeconds`, with the
 * instructions at their allowance. Main sizes the context from this before
 * the instructions are measured; the worker never goes below it.
 * @param {number} maxRecordingSeconds `audio.maxRecordingSeconds`
 * @returns {number} tokens, within [CLEAN_CONTEXT_MIN, CLEAN_CONTEXT_MAX]
 */
function cleanContextFor(maxRecordingSeconds) {
  return cleanContextSize(CLEAN_PROMPT_TOKENS, cleanTranscriptBudget(maxRecordingSeconds));
}

// How long one local cleanup may wait on a worker that is alive but silent.
//
// The worker heartbeats while a request has nothing to report (engines/
// host.js): a cold model load, the prompt's prefill, a reasoning model's
// thoughts. That keeps a slow CPU from being retired mid-load, but a wedged
// llama.cpp call heartbeats too, because it leaves the worker's event loop
// free. The heartbeats are honoured only up to a ceiling, and the request then
// times out one silence deadline (180 s) later. Under the old fixed ceiling of
// 20 minutes, with one retry after ENGINE_TIMEOUT, a stuck cleanup held a
// dictation in "processing" for (20 + 3) x 2 = 46 minutes before the raw
// transcript was used.
//
// The ceiling is now this budget, sized for the request at hand at the speeds
// of a slow CPU, and a request that outlives it is not retried (util/retry.js):
//   base       queueing behind a cancelled preview, a context rebuild
//   + load     when the model isn't loaded in the worker yet
//   + prefill  instructions + transcript, at CLEAN_WAIT_PREFILL_TPS
//   + output   the generation cap, at CLEAN_WAIT_DECODE_TPS, for a model that
//              thinks before its first visible word
// capped at CLEAN_WAIT_MAX_MS, the old fixed ceiling, which the longest
// dictations on the slowest machines still get. Visible output is progress,
// and progress restarts the clock, so a slow but steady generation is never
// cut off. The total wait before the fallback is at most the budget + 180 s
// after the last progress: about 5 minutes for a short dictation on a warm
// model, 8 cold, 23 at the very most (docs/cleanup-models.md).
const CLEAN_WAIT_BASE_MS = 60 * 1000;
// A 7.5 GB model from a slow disk (~50 MB/s), plus the context.
const CLEAN_WAIT_COLD_LOAD_MS = 3 * 60 * 1000;
// Prompt tokens a second: a 12B model on a slow CPU (the benchmark's 12-thread
// CPU prefilled gemma-3-12b at ~70; docs/cleanup-models.md).
const CLEAN_WAIT_PREFILL_TPS = 15;
// Generated tokens a second for the same machine and model (the benchmark
// decoded 12B models at 2-5 tok/s under load).
const CLEAN_WAIT_DECODE_TPS = 5;
// Characters per token, erring towards more tokens (as REMOTE_CHARS_PER_TOKEN).
const CLEAN_WAIT_CHARS_PER_TOKEN = 3;
const CLEAN_WAIT_MAX_MS = 20 * 60 * 1000;

/**
 * How long a local cleanup may go without visible progress before it is
 * given up and the raw transcript is used (see above).
 * @param {{promptChars?: number, transcriptChars?: number, outputRatio?: number, cold?: boolean}} turn
 *   the instructions' and the transcript's length in characters, the style's
 *   output ratio, and whether the worker still has to load the model
 * @returns {number} milliseconds, at most CLEAN_WAIT_MAX_MS
 */
function cleanWaitBudgetMs({ promptChars, transcriptChars, outputRatio = 1, cold = false } = {}) {
  const chars = (/** @type {any} */ n) => (Number.isFinite(n) && n > 0 ? n : 0);
  const tokens = (/** @type {number | undefined} */ n) => Math.ceil(chars(n) / CLEAN_WAIT_CHARS_PER_TOKEN);
  const prefill = tokens(promptChars) + tokens(transcriptChars);
  const output = cleanMaxTokens(tokens(transcriptChars), outputRatio);
  const ms =
    CLEAN_WAIT_BASE_MS +
    (cold ? CLEAN_WAIT_COLD_LOAD_MS : 0) +
    (prefill / CLEAN_WAIT_PREFILL_TPS) * 1000 +
    (output / CLEAN_WAIT_DECODE_TPS) * 1000;
  return Math.min(CLEAN_WAIT_MAX_MS, Math.ceil(ms));
}

module.exports = {
  CLEAN_WAIT_MAX_MS,
  cleanWaitBudgetMs,
  CLEAN_CONTEXT_SLACK_TOKENS,
  CLEAN_CONTEXT_MIN,
  CLEAN_CONTEXT_MAX,
  CLEAN_RUNAWAY_MESSAGE,
  CLEAN_EMPTY_MESSAGE,
  cleanupError,
  cleanBudgetError,
  CLEAN_PROMPT_TOKENS,
  MAX_OUTPUT_RATIO,
  cleanOutputTokens,
  cleanContextNeed,
  cleanContextSize,
  cleanContextFor,
  cleanTranscriptBudget,
  cleanMaxTokens,
  remoteCleanMaxTokens,
  REMOTE_REASONING_TOKENS,
  REMOTE_REASONING_MODEL_TOKENS,
  cleanBudgetMessage,
};
