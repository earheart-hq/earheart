// Every outbound HTTP request of the main process goes through here (model and
// update downloads, Hugging Face lookups, the user's OpenAI-compatible
// services). Node's global fetch ignores the system proxy settings and the OS
// trust store, so behind a corporate proxy or a TLS-inspecting gateway with its
// own root CA the first-run model download simply fails. Electron's net.fetch
// runs on Chromium's network stack, which honours both.
//
// net.fetch also brings Chromium's HTTP cache and cookie jar along, which
// Node's fetch never had: an update feed answered from cache would hide a
// release, and a multi-GB model would be copied into the cache. So every
// request defaults to `cache: "no-store"` and `credentials: "omit"`.
//
// Outside Electron (node --test, scripts) `require("electron")` is just the
// binary's path, so the global fetch is used — looked up per call, so tests
// that swap `globalThis.fetch` keep working. net.fetch throws before the app
// is ready, so an early call waits for it instead of silently going around the
// proxy.

function defaultElectron() {
  try {
    return require("electron");
  } catch {
    return null;
  }
}

/**
 * @param {{ loadElectron?: () => any }} [deps]
 * @returns {(url: string, init?: RequestInit) => Promise<Response>}
 */
function createHttpFetch({ loadElectron = defaultElectron } = {}) {
  return async function httpFetch(url, init = {}) {
    const electron = loadElectron();
    const net = electron && typeof electron === "object" ? electron.net : null;
    if (typeof net?.fetch !== "function") return globalThis.fetch(url, init);
    const app = electron.app;
    if (app && typeof app.isReady === "function" && !app.isReady()) await app.whenReady();
    return net.fetch(url, { cache: "no-store", credentials: "omit", ...init });
  };
}

const httpFetch = createHttpFetch();

module.exports = { httpFetch, createHttpFetch };
