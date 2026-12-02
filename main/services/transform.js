// Voice-command transform client (#344). Speaks the OpenAI-compatible chat
// completions contract like cleanup.js and shares its transport and error
// handling (requestJson / transport-error). It only ever talks to the service
// the user configured under Settings → Commands: there is no fallback to the
// cleanup or STT endpoints, because the selected text it sends is private.
//
// Unlike cleanup, a reply cut off at the token limit is a failure and so is an
// empty one: half a rewrite pasted over a selection is worse than none.

const { serviceUrl, authHeaders } = require("./service-url");
const { requestCompletion } = require("./token-cap");
const { REMOTE_REASONING_MODEL_TOKENS } = require("../util/clean-budget");
const { stripThinking } = require("./cleanup");
const {
  transformMessages,
  transformMaxTokens,
  TRANSFORM_TEMPERATURE,
  transformError,
} = require("../util/transform-turn");

/**
 * @param {{instruction: string, selection?: string}} request
 * @param {import("./service-url").ServiceConfig} cfg - settings.commands slice (remote fields)
 * @param {AbortSignal} [signal]
 * @returns {Promise<string>} the transformed text
 */
async function transform({ instruction, selection = "" }, cfg, signal) {
  if (!cfg?.baseUrl || !cfg?.model) {
    throw new Error("The command service isn't set up: add its URL and model in Settings → Dictation → Voice commands");
  }
  const url = serviceUrl(cfg.baseUrl, "/chat/completions");
  const { system, user } = transformMessages({ instruction, selection });
  // The user's output budget, plus the reasoning allowance once the model is
  // known to reason (token-cap.js, which also picks the parameter's spelling).
  const budget = transformMaxTokens(cfg.maxOutputTokens);
  const data = await requestCompletion(
    url,
    {
      headers: { "Content-Type": "application/json", ...authHeaders(cfg.apiKey) },
      body: {
        model: cfg.model,
        temperature: TRANSFORM_TEMPERATURE,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      },
      cap: (reasoning) => budget + (reasoning ? REMOTE_REASONING_MODEL_TOKENS : 0),
    },
    { service: "Command service", timeoutMs: cfg.timeoutMs || 120000, signal }
  );
  const choice = data.choices?.[0];
  if (choice?.finish_reason === "length") throw transformError("TRANSFORM_TRUNCATED");
  const content = choice?.message?.content;
  if (typeof content !== "string") throw new Error("Command service returned no message content");
  const text = stripThinking(content, { preserveWhitespace: true, source: `${instruction}\n${selection}` });
  if (!text.trim()) throw transformError("TRANSFORM_EMPTY");
  return text;
}

module.exports = { transform };
