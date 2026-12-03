// Fetch updater metadata with a finite deadline. Kept separate from the
// updater state machine so the network and file-feed paths are unit-testable.

const fsp = require("node:fs/promises");
const { fileURLToPath } = require("node:url");
const { HTTP_TIMEOUT_MS } = require("./service-url");
const { httpFetch } = require("../util/http-fetch");

/**
 * Fetch a URL as text; supports file:// so local update feeds keep working.
 * @param {string} url
 * @param {{ timeoutMs?: number, fetchImpl?: typeof httpFetch }} [opts]
 * @returns {Promise<string>}
 */
async function fetchUpdateText(url, { timeoutMs = HTTP_TIMEOUT_MS, fetchImpl = httpFetch } = {}) {
  if (url.startsWith("file://")) {
    return fsp.readFile(fileURLToPath(url), "utf8");
  }
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const res = await fetchImpl(url, {
      headers: { Accept: "text/plain, */*" },
      signal,
    });
    if (res.status === 404) throw new Error("No release feed found");
    if (!res.ok) throw new Error(`Update server returned HTTP ${res.status}`);
    return await res.text();
  } catch (err) {
    // The deadline, not the error's name: net.fetch reports one that fires
    // mid-body as a plain AbortError.
    if (signal.aborted) {
      throw new Error("Update server timed out");
    }
    if (/^(No release feed|Update server returned)/.test(/** @type {Error} */ (err).message)) throw err;
    throw new Error(`Could not reach the update server: ${/** @type {Error} */ (err).message}`);
  }
}

module.exports = { fetchUpdateText };
