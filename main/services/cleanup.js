// Transcript cleanup client. Speaks the OpenAI-compatible chat completions
// contract (`POST {baseUrl}/chat/completions`), so it works with Ollama,
// llama.cpp, LM Studio, vLLM, OpenRouter, OpenAI, or anything else compatible.

const { resolveCleanup, remoteSamplingBody } = require("../cleanup-styles");
const { cleanupError, remoteCleanMaxTokens } = require("../util/clean-budget");
const { cleanupInstructions, fenceTranscript } = require("../util/cleanup-turn");
const { checkCleanupOutput } = require("../util/cleanup-output");
const { serviceUrl, authHeaders } = require("./service-url");
const { requestCompletion } = require("./token-cap");

const LEADING_BLOCK = /^\s*<think>[\s\S]*?<\/think>/i;
const CLOSER = /<\/think>/gi;

// Reasoning models may emit <think>...</think> blocks; strip them. Reasoning
// always comes first, so only a block that opens the reply counts: a tag the
// answer mentions mid-sentence ("wrap it in a <think> block") is the user's
// text. `source` is what the model was given (transcript, selection); closers
// it already contained may legitimately reappear in the answer.
/**
 * @param {string} text
 * @param {{ preserveWhitespace?: boolean, source?: string }} [opts]
 * @returns {string}
 */
function stripThinking(text, { preserveWhitespace = false, source = "" } = {}) {
  const sourceClosers = (String(source).match(CLOSER) || []).length;
  let answer = text;
  for (;;) {
    while (LEADING_BLOCK.test(answer)) answer = answer.replace(LEADING_BLOCK, "");
    // A response can hit its token/time limit before the closing tag. Treat
    // everything after an unmatched leading opener as reasoning too; clean()
    // will reject it when that leaves no answer; the pipeline preserves raw text.
    if (/^\s*<think>/i.test(answer)) return "";
    // R1-style chat templates put the opener in the prompt, so the reply
    // starts mid-reasoning and only the closer arrives — sometimes more than
    // once, and sometimes followed by another paired block. While there are
    // closers beyond those the source had, everything up to the first one is
    // reasoning, unless an opener comes first (then it's a mention); after
    // each cut the leading-block rule runs again. Runs after the paired rule,
    // so a closer a leading block consumed can't take an answer with it.
    const closers = [...answer.matchAll(CLOSER)];
    if (closers.length <= sourceClosers) break;
    const first = closers[0];
    if (/<think>/i.test(answer.slice(0, first.index))) break;
    answer = answer.slice(first.index + first[0].length);
  }
  return preserveWhitespace ? answer : answer.trim();
}

/**
 * @param {string} transcript - raw transcription text
 * @param {import("./service-url").ServiceConfig} cfg - settings.cleanup slice
 * @param {AbortSignal} [signal]
 * @returns {Promise<string>} cleaned text
 */
async function clean(transcript, cfg, signal) {
  const url = serviceUrl(cfg?.baseUrl, "/chat/completions");
  const headers = { "Content-Type": "application/json", ...authHeaders(cfg.apiKey) };

  // The selected style supplies the system prompt (base + its directive), the
  // sampling profile and the output ratio; remoteSamplingBody emits only the
  // portable fields. The transcript goes fenced, with the same note the
  // built-in turn carries (main/util/cleanup-turn.js), and the cap is the
  // built-in one plus room for reasoning (remoteCleanMaxTokens; how it is sent,
  // and how much reasoning room, is token-cap.js's).
  const { systemPrompt, sampling, outputRatio } = resolveCleanup(cfg);

  const data = await requestCompletion(
    url,
    {
      headers,
      body: {
        model: cfg.model,
        ...remoteSamplingBody(sampling),
        messages: [
          { role: "system", content: cleanupInstructions(systemPrompt) },
          { role: "user", content: fenceTranscript(transcript) },
        ],
      },
      cap: (reasoning) => remoteCleanMaxTokens(transcript, outputRatio, { reasoning }),
    },
    { service: "Cleanup service", timeoutMs: cfg.timeoutMs || 120000, signal }
  );
  const choice = data.choices?.[0];
  // The server cut the answer off at its token limit. A half-cleaned
  // transcript is not a cleanup result; throwing sends the pipeline down the
  // same raw-transcript fallback the in-process engine uses for a runaway.
  if (choice?.finish_reason === "length") throw cleanupError("CLEANUP_RUNAWAY");
  const content = choice?.message?.content;
  if (typeof content !== "string") {
    throw new Error("Cleanup service returned no message content");
  }
  const cleaned = stripThinking(content, { source: transcript });
  if (cleaned.length === 0) throw cleanupError("CLEANUP_EMPTY");
  // An answer to the dictation rather than a cleanup of it throws, and the
  // pipeline delivers the raw transcript (main/util/cleanup-output.js).
  return checkCleanupOutput(transcript, cleaned, {
    outputRatio,
    style: cfg.style,
    formattingStyle: cfg.formattingStyle,
  });
}

module.exports = { clean, stripThinking };
