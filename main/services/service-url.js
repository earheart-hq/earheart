// Validate a user-supplied OpenAI-compatible service base before appending an
// endpoint. Keep the base path (for example `/v1`) rather than using URL
// resolution, which would replace it when the endpoint starts with a slash.
/**
 * The remote-service fields of a settings section (`stt`, `cleanup`,
 * `commands`) that the HTTP clients in this directory read.
 * @typedef {{ baseUrl?: string, apiKey?: string, model?: string, language?: string, timeoutMs?: number,
 *   style?: string, formattingStyle?: string, maxOutputTokens?: number }} ServiceConfig
 */

function serviceUrl(baseUrl, route) {
  const base = typeof baseUrl === "string" ? baseUrl.trim() : "";
  if (!base) throw new Error("Base URL is required");

  let parsed;
  try {
    parsed = new URL(base);
  } catch {
    // Echo what the user typed so a typo is visible, but not a query or
    // fragment: some providers take the API key there.
    throw new Error(`Invalid base URL: ${base.replace(/[?#][\s\S]*$/, "")}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Base URL must use http or https, got ${parsed.protocol}`);
  }
  // The route goes on the path, ahead of any query or fragment the base
  // carries (some providers take a key or an API version there).
  const cut = base.search(/[?#]/);
  const pathPart = cut === -1 ? base : base.slice(0, cut);
  const suffix = cut === -1 ? "" : base.slice(cut);
  return pathPart.replace(/\/+$/, "") + route + suffix;
}

// The origin (scheme, host and port) a base URL sends to, or null when it
// names none. An API key is saved for one origin: see withSavedKey
// (main/ipc/models.js) and withResolvedKeys (main/ipc/settings.js).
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
function authHeaders(apiKey) {
  return apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
}

module.exports = { serviceUrl, serviceOrigin, authHeaders, HTTP_TIMEOUT_MS };
