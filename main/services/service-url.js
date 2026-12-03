// Validate a user-supplied OpenAI-compatible service base before appending an
// endpoint. Keep the base path (for example `/v1`) rather than using URL
// resolution, which would replace it when the endpoint starts with a slash.
/**
 * The remote-service fields of a settings section (`stt`, `cleanup`,
 * `commands`) that the HTTP clients in this directory read.
 * @typedef {{ baseUrl?: string, apiKey?: string, model?: string, language?: string, timeoutMs?: number,
 *   style?: string, formattingStyle?: string, maxOutputTokens?: number }} ServiceConfig
 */

const { userError } = require("../error-text");

// A base URL the user typed that can't be used: worded for them by its key
// (main/error-text.js), so a Settings Test or model lookup shows it translated.
/**
 * @param {string} key
 * @param {Record<string, string | number>} [params]
 */
const invalid = (key, params) => userError("INVALID_SERVICE_URL", key, params);

/**
 * @param {unknown} baseUrl - user-supplied; anything but a non-blank http(s) URL string is refused
 * @param {string} route - endpoint path, e.g. "/chat/completions"
 * @returns {string}
 */
function serviceUrl(baseUrl, route) {
  const base = typeof baseUrl === "string" ? baseUrl.trim() : "";
  if (!base) throw invalid("error.baseUrlRequired");

  let parsed;
  try {
    parsed = new URL(base);
  } catch {
    // Echo what the user typed so a typo is visible, but not a query or
    // fragment: some providers take the API key there.
    throw invalid("error.baseUrlInvalid", { url: base.replace(/[?#][\s\S]*$/, "") });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw invalid("error.baseUrlProtocol", { protocol: parsed.protocol });
  }
  // The route goes on the path, before any query the base carries (Azure-style
  // ?api-version=…); a fragment never reaches the server, so it is dropped.
  // Textual, not via URL serialisation, so a plain base comes back as typed.
  const [, head, query = ""] = /** @type {RegExpMatchArray} */ (base.match(/^([^?#]*)(\?[^#]*)?/));
  return head.replace(/\/+$/, "") + route + query;
}

// The origin (scheme, host and port) a base URL sends to, or null when it
// names none. An API key is saved for one origin: see withSavedKey
// (main/ipc/models.js) and withResolvedKeys (main/ipc/settings.js).
/**
 * @param {unknown} url
 * @returns {string | null}
 */
function serviceOrigin(url) {
  try {
    return new URL(String(url ?? "").trim()).origin;
  } catch {
    return null;
  }
}

// Default deadline for a short metadata request (a model list, an update feed).
// Transcription and cleanup take their own, longer, per-service timeout.
const HTTP_TIMEOUT_MS = 15000;

// The Bearer header OpenAI-compatible services expect, or none without a key,
// so a keyless local server never sees an empty `Authorization`.
/**
 * @param {string} [apiKey]
 * @returns {Record<string, string>}
 */
function authHeaders(apiKey) {
  return apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
}

module.exports = { serviceUrl, serviceOrigin, authHeaders, HTTP_TIMEOUT_MS };
