// The generation cap on a chat-completions request (cleanup.js, transform.js).
//
// Two kinds of server need more than a plain `max_tokens`:
//
// - Some refuse the parameter. OpenAI's reasoning models answer `max_tokens`
//   with a 400 ("Use 'max_completion_tokens' instead"), and a few
//   OpenAI-compatible servers know only one of the two spellings. A 400 that
//   names the cap (transport-error.js reads just that much of its body) is
//   sent again with the next spelling, then with no cap at all; the spelling
//   the server took is remembered per endpoint for the session. A 400 is a
//   request the server refused before running it, so the re-send bills nothing
//   twice. Any other 400 is thrown as before.
// - Reasoning models think before answering, and those tokens count against
//   the cap. A model is taken to reason once a reply shows it (reasoning-token
//   usage, a reasoning field, a leading <think> block) or its server asked for
//   `max_completion_tokens`, which exists because reasoning counts; from then
//   on, per endpoint and model for the session, its cap gets the larger
//   reasoning allowance (`cap(true)`). A reply cut off at the cap the first
//   time reasoning shows is sent once more with that room: otherwise the first
//   cleanup of every session would fall back to the raw transcript. That
//   re-send is billed, but only once per model per session, and the reply it
//   replaces had no answer to deliver. A cut-off reply with no sign of
//   reasoning is not sent again (a model that loops would just loop again).

const { requestJson } = require("./transport-error");

// Tried in this order; null sends no cap.
const SPELLINGS = ["max_tokens", "max_completion_tokens", null];

/** @type {Map<string, string|null>} endpoint URL → the spelling it took */
const spellingFor = new Map();
/** @type {Set<string>} endpoint URL + model, known to reason */
const reasoners = new Set();

/**
 * Whether a chat-completions reply shows the model reasoned.
 * @param {any} data
 * @returns {boolean}
 */
function showsReasoning(data) {
  const tokens = data?.usage?.completion_tokens_details?.reasoning_tokens;
  if (Number.isFinite(tokens) && tokens > 0) return true;
  const message = data?.choices?.[0]?.message;
  for (const field of ["reasoning_content", "reasoning"]) {
    if (typeof message?.[field] === "string" && message[field].trim()) return true;
  }
  return typeof message?.content === "string" && /^\s*<think>/i.test(message.content);
}

/**
 * POST a chat-completions request with its generation cap, handling the cases
 * above. Resolves to the parsed reply; every failure is requestJson's.
 * @param {string} url the endpoint (serviceUrl(...))
 * @param {{headers: Record<string, string>, body: Record<string, any>, cap: (reasoning: boolean) => number}} request
 *   `body` without the cap; `cap(reasoning)` sizes it
 * @param {{service: string, timeoutMs: number, signal?: AbortSignal}} opts requestJson's
 * @returns {Promise<any>}
 */
async function requestCompletion(url, { headers, body, cap }, opts) {
  const modelKey = `${url}\n${body.model}`;
  let index = spellingFor.has(url) ? SPELLINGS.indexOf(spellingFor.get(url)) : 0;
  let resent = false;
  for (;;) {
    const spelling = SPELLINGS[index];
    const reasoning = reasoners.has(modelKey);
    const payload = spelling ? { ...body, [spelling]: cap(reasoning) } : body;
    let data;
    try {
      data = await requestJson(url, { method: "POST", headers, body: JSON.stringify(payload) }, opts);
    } catch (err) {
      if (!err?.rejectsTokenCap || index === SPELLINGS.length - 1) throw err;
      index++;
      if (SPELLINGS[index] === "max_completion_tokens") reasoners.add(modelKey);
      continue;
    }
    spellingFor.set(url, spelling);
    if (!reasoning && showsReasoning(data)) {
      reasoners.add(modelKey);
      if (spelling && !resent && data?.choices?.[0]?.finish_reason === "length") {
        resent = true;
        continue;
      }
    }
    return data;
  }
}

module.exports = { requestCompletion, showsReasoning };
