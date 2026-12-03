// Plain copy for a remote service that never answered. fetch() reports these as
// "fetch failed" or "The operation was aborted due to timeout", which reach the
// overlay, the notification and the Settings Test result verbatim. The
// original error rides along as `cause`, so the log keeps the technical detail.
//
// Used by every client of a user-configured OpenAI-compatible service: stt.js,
// cleanup.js and models-remote.js. hf-models.js and update-fetch.js keep their
// own wrapping on purpose: they take an injected fetch and talk to fixed hosts
// (Hugging Face, the update feed, file:// in tests), not a service the user set up.
//
// Requests go through util/http-fetch.js (Electron's net.fetch in the app, so
// the system proxy and trust store apply). Both its error dialect
// (`net::ERR_*` messages) and Node fetch's (`cause.code`) are read below.

const { httpFetch } = require("../util/http-fetch");

// Each failure carries a `code` (or, for an HTTP error, its `status`) so the
// pipeline can tell a passing failure it should retry (util/retry.js) from one
// a retry would only repeat; the message stays the user-facing copy.
//
// The retried calls are paid POSTs, so a transport failure is only
// SERVICE_UNREACHABLE when the request provably never reached the service
// (refused, DNS, no network, proxy down). Any other one — a reset after the
// upload, an empty response, an error not recognised here — may follow a
// request the service ran: SERVICE_CONNECTION_FAILED, same copy, not retried.
/**
 * An error the services throw: a `code` the pipeline branches on, and the key
 * the UI words it with.
 * @typedef {Error & { code?: string, i18n?: { key: string, params?: Record<string, string | number> } }} CodedError
 */
/**
 * What fetch() hangs on an error as its `cause`: Node's errno (an
 * AggregateError's `errors` for a dual-stack host), or undici's message.
 * @typedef {{ code?: string, message?: string, errors?: unknown }} FetchCause
 */
/** @typedef {Error & { cause?: FetchCause }} FetchError */

/**
 * @param {CodedError} err
 * @param {string} code
 * @param {{ key: string, params?: Record<string, string | number> }} [i18n]
 * @returns {CodedError}
 */
function coded(err, code, i18n) {
  err.code = code;
  // A stable key plus allowlisted parameters, so the message can be formatted
  // in the UI language where it is shown (main/error-text.js). The English
  // `message` stays for logs and tests; neither carries a response body.
  if (i18n) err.i18n = i18n;
  return err;
}

/**
 * @param {FetchError} err - what fetch() or the body read threw
 * @param {string} url - the request URL (its host names the unreachable server)
 * @param {{service: string, timeoutS: number}} opts
 * @returns {Error} the error to throw
 */
function transportError(err, url, { service, timeoutS }) {
  // The caller cancelled: that is not a failure to describe, and the pipeline
  // tells a cancel apart by its name.
  if (err?.name === "AbortError") return err;
  if (err?.name === "TimeoutError") return timeoutError(err, service, timeoutS);
  if (isRedirectRefusal(err)) {
    return coded(new Error(`${service} redirected to another address`, { cause: err }), "SERVICE_REDIRECT", {
      key: "error.serviceRedirect",
      params: { service },
    });
  }
  const host = new URL(url).host;
  return coded(
    new Error(`Couldn't reach ${host}`, { cause: err }),
    neverSent(err) ? "SERVICE_UNREACHABLE" : "SERVICE_CONNECTION_FAILED",
    { key: "error.serviceUnreachable", params: { host } }
  );
}

/**
 * @param {Error | undefined} cause
 * @param {string} service
 * @param {number} timeoutS
 * @returns {CodedError}
 */
function timeoutError(cause, service, timeoutS) {
  return coded(new Error(`${service} didn't answer within ${timeoutS} s`, { cause }), "SERVICE_TIMEOUT", {
    key: "error.serviceTimeout",
    params: { service, seconds: timeoutS },
  });
}

// Failures before any connection to the service existed, so no request
// reached it. Node fetch: the cause's errno (an AggregateError when every
// address of a dual-stack host failed). net.fetch: Chromium's net error, which
// is the whole message.
/** @type {Set<string | undefined>} */
const NEVER_SENT_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EAI_NONAME",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);
const NEVER_SENT_NET =
  /^net::ERR_(CONNECTION_REFUSED|NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED|ADDRESS_UNREACHABLE|INTERNET_DISCONNECTED|PROXY_CONNECTION_FAILED|CONNECTION_TIMED_OUT|UNSAFE_PORT)$/;

/** @param {FetchError} err */
function neverSent(err) {
  if (typeof err?.message === "string" && NEVER_SENT_NET.test(err.message)) return true;
  const cause = err?.cause;
  if (!cause) return false;
  // A port fetch refuses to use (undici's "bad port") is blocked locally.
  if (NEVER_SENT_CODES.has(cause.code) || cause.message === "bad port") return true;
  const all = Array.isArray(cause.errors) ? cause.errors : [];
  return all.length > 0 && all.every((e) => NEVER_SENT_CODES.has(e?.code));
}

// requestJson asks fetch not to follow redirects (`redirect: "error"`):
// net.fetch would carry the Authorization header to whatever host a redirect
// names. This is how each fetch reports the refusal.
/** @param {FetchError} err */
function isRedirectRefusal(err) {
  return /redirect policy was 'error'/.test(err?.message) || err?.cause?.message === "unexpected redirect";
}

/**
 * Retry-After (RFC 9110): delay-seconds or an HTTP-date. Milliseconds from
 * `now`, never negative; undefined when absent or unreadable.
 * @param {string|null|undefined} value
 * @param {number} [now]
 * @returns {number|undefined}
 */
function parseRetryAfter(value, now = Date.now()) {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  if (!/[a-z]/i.test(text)) return undefined;
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

// The deadline covers the body too: a server that sends headers and then stalls
// is a timeout, not a malformed reply. A JSON parse failure (SyntaxError) means
// the reply wasn't JSON; its error is not kept as the cause, because its
// message quotes the start of the body, and providers echo keys and dictated
// text there. Anything else (undici's "terminated") is the connection dropping
// mid-reply.
/**
 * @param {Response} res
 * @param {string} url
 * @param {{service: string, timeoutS: number}} opts
 * @returns {Promise<any>} the parsed JSON reply
 */
async function readJson(res, url, opts) {
  try {
    return await res.json();
  } catch (err) {
    if (
      /** @type {Error | undefined} */ (err)?.name === "AbortError" ||
      /** @type {Error | undefined} */ (err)?.name === "TimeoutError"
    ) {
      throw transportError(/** @type {FetchError} */ (err), url, opts);
    }
    if (/** @type {Error | undefined} */ (err)?.name === "SyntaxError") {
      throw coded(new Error(`${opts.service} returned a response that isn't JSON`), "SERVICE_BAD_REPLY", {
        key: "error.serviceBadReply",
        params: { service: opts.service },
      });
    }
    throw coded(
      new Error(`${opts.service} dropped the connection before finishing its reply`, { cause: err }),
      "SERVICE_DROPPED",
      { key: "error.serviceDropped", params: { service: opts.service } }
    );
  }
}

// Unauthorized and forbidden almost always mean the key, so say where it lives.
// A 429 or 503 keeps its Retry-After for util/retry.js.
/**
 * @param {string} service
 * @param {number} status
 * @param {Headers} [headers]
 */
function statusError(service, status, headers) {
  const hint = status === 401 || status === 403 ? " — check the API key in Settings" : "";
  const keyIssue = status === 401 || status === 403;
  /** @type {Error & { status: number, i18n: object, retryAfterMs?: number }} */
  const err = Object.assign(new Error(`${service} error ${status}${hint}`), {
    status,
    i18n: { key: keyIssue ? "error.serviceAuth" : "error.serviceStatus", params: { service, status } },
  });
  if (status === 429 || status === 503) {
    const retryAfterMs = parseRetryAfter(headers?.get?.("retry-after"));
    if (retryAfterMs !== undefined) err.retryAfterMs = retryAfterMs;
  }
  return err;
}

// What a 400 says when the server won't take the generation cap as sent:
// OpenAI's reasoning models ("Unsupported parameter: 'max_tokens' ... Use
// 'max_completion_tokens' instead"), servers that only know one spelling
// ("unknown field `max_completion_tokens`"), or a cap larger than the model's
// context (vLLM names the parameter). Only the first few KB are read.
const TOKEN_CAP_REFUSAL = /max_tokens|max_completion_tokens|unsupported[ _]parameter|maximum context length/i;
const ERROR_PEEK_BYTES = 4096;

// A refusal of the cap's size rather than its name: the parameter is fine,
// the number is not. vLLM ("'max_tokens' is too large: 4096. This model's
// maximum context length is 2048 tokens and your request has 120 input tokens
// (4096 > 2048 - 120)", or before that "This model's maximum context length
// is 2048 tokens. However, you requested 4216 tokens (120 in the messages,
// 4096 in the completion)"), OpenAI ("max_tokens is too large: 50000. This
// model supports at most 16384 completion tokens") and the like.
const CAP_TOO_LARGE = /too large|maximum context length|at most \d|less than or equal to \d/i;
const NAMES_CAP = /max_tokens|max_completion_tokens/i;
const CONTEXT_LENGTH = /maximum context length is (\d+)/i;
const INPUT_TOKENS = /request has (\d+) input tokens|\((\d+) in the messages/i;
const OUTPUT_LIMIT = /at most (\d+)(?: completion| output)? tokens|less than or equal to (\d+)/i;

/**
 * The cap the server says it would take, from a "too large" refusal: the
 * context left after the input (input-dependent, so `perRequest`), or the
 * model's stated output limit. Null when the body gives no usable number.
 * @param {string} text
 * @returns {{limit: number, perRequest: boolean} | null}
 */
function statedCapLimit(text) {
  const context = CONTEXT_LENGTH.exec(text);
  const input = INPUT_TOKENS.exec(text);
  if (context && input) return { limit: Number(context[1]) - Number(input[1] ?? input[2]), perRequest: true };
  const output = OUTPUT_LIMIT.exec(text);
  if (output) return { limit: Number(output[1] ?? output[2]), perRequest: false };
  return null;
}

/**
 * Whether an error reply's body names the token-cap parameter, and when it
 * refuses the cap's size, what the server says it would take. Only those
 * facts are kept, never the text. Never throws: an unreadable body (cut off,
 * cancelled, past the deadline) is just "no".
 * @param {Response} res
 * @returns {Promise<null | {tooLarge: boolean, limit?: number, perRequest?: boolean}>}
 */
async function refusesTokenCap(res) {
  const reader = res.body?.getReader?.();
  if (!reader) return null;
  try {
    const decoder = new TextDecoder();
    let text = "";
    while (text.length < ERROR_PEEK_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    if (!TOKEN_CAP_REFUSAL.test(text)) return null;
    if (!CAP_TOO_LARGE.test(text)) return { tooLarge: false };
    const stated = statedCapLimit(text);
    // A context overflow that names neither the cap nor a number to shrink it
    // to is the input's: a smaller cap can't help, so it is a plain 400.
    if (!stated && !NAMES_CAP.test(text)) return null;
    return { tooLarge: true, ...stated };
  } catch {
    return null;
  } finally {
    reader.cancel().catch(() => {});
  }
}

/**
 * One request to an OpenAI-compatible service, with its deadline covering the
 * reply's body too, and every failure in the plain copy above.
 * @param {string} url
 * @param {RequestInit} init - method, headers, body (no signal)
 * @param {{service: string, timeoutMs: number, signal?: AbortSignal}} opts
 * @returns {Promise<any>} the parsed JSON reply
 */
async function requestJson(url, init, { service, timeoutMs, signal }) {
  const failure = { service, timeoutS: timeoutMs / 1000 };
  const timeout = AbortSignal.timeout(timeoutMs);
  // Which signal fired tells a cancel from a timeout, not the error's name:
  // net.fetch rejects a body read cut off by the deadline with a plain
  // AbortError, which would otherwise pass for the user's cancel.
  /**
   * @param {Error | undefined} err
   * @returns {Error | null}
   */
  const settled = (err) => {
    if (signal?.aborted) return err?.name === "AbortError" ? err : (signal.reason ?? err);
    if (timeout.aborted) return timeoutError(err, service, failure.timeoutS);
    return null;
  };
  let res;
  try {
    res = await httpFetch(url, {
      ...init,
      // The user's key rides on these requests: never let a redirect carry it
      // to another host.
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (err) {
    throw settled(/** @type {Error} */ (err)) || transportError(/** @type {FetchError} */ (err), url, failure);
  }
  if (!res.ok) {
    // A 400 is read just far enough to tell whether it refused the token cap
    // (services/token-cap.js); only that yes/no and the limit it states are
    // kept, never the text.
    const capRefusal = res.status === 400 ? await refusesTokenCap(res) : null;
    // A cancel or the deadline while that read ran wins over the 400.
    const stopped = res.status === 400 ? settled(undefined) : null;
    if (stopped) throw stopped;
    // Any other error body is never read; left unread it holds its connection
    // until garbage collection. Released in the background: its outcome is moot.
    Promise.resolve()
      .then(() => res.body?.cancel?.())
      .catch(() => {});
    const err = statusError(service, res.status, res.headers);
    if (capRefusal) Object.assign(err, { rejectsTokenCap: true, capRefusal });
    throw err;
  }
  try {
    return await readJson(res, url, failure);
  } catch (err) {
    throw settled(/** @type {Error} */ (err)) || err;
  }
}

module.exports = { transportError, statusError, readJson, requestJson, parseRetryAfter };
