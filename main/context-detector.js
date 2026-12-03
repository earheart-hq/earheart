// Where is this dictation going? (#336) The frontmost application and, when it
// is a supported browser, the host of the page in its front tab.
//
// Support (see docs/formatting-profiles.md):
//   macOS    frontmost app via System Events; browser host via Apple Events
//            (Safari, Chromium-family browsers, Arc). Needs the Automation
//            permission for the browser, asked by macOS on first use.
//   others   unsupported → the caller falls back to the default style.
//
// Guarantees:
//   - Never throws and never rejects; every failure is "unavailable".
//   - Bounded by a timeout, so it can never hold up dictation.
//   - A browser is queried ONLY when System Events says it is frontmost, so a
//     non-running or background browser is never launched or asked.
//   - Only the hostname leaves this module. The full URL, the page title and
//     the document are never returned, logged or stored; error paths log the
//     failure kind, not tool output (which can contain the URL).
//   - A query is never killed at the dictation's deadline: the first one to a
//     browser can be waiting on macOS's Automation dialog, and killing it
//     would take the dialog down and raise it again on the next dictation.
//     The dictation stops waiting after DETECT_TIMEOUT_MS; the query runs on
//     (up to QUERY_TIMEOUT_MS) and, while it does, the same query is not
//     started again; that dictation goes without the answer.

const { execFileAsync } = require("./util/exec-file");
const { OSASCRIPT } = require("./util/system-tools");
const { normalizeHost } = require("./formatting-profiles");
const logger = require("./util/logger");

// How long a dictation waits for each answer.
const DETECT_TIMEOUT_MS = 700;
// How long a query may run before it is killed: long enough to answer the
// Automation dialog (as deliver.js gives osascript for the paste).
const QUERY_TIMEOUT_MS = 30000;

const FRONTMOST_SCRIPT =
  'tell application "System Events" to get {bundle identifier, name} of first application process whose frontmost is true';

// Bundle id → how to ask for the front tab's URL. `current tab` is Safari's
// AppleScript term; Chromium-family browsers and Arc say `active tab`.
const BROWSERS = new Map([
  ["com.apple.safari", "current tab"],
  ["com.apple.safaritechnologypreview", "current tab"],
  ["com.google.chrome", "active tab"],
  ["com.google.chrome.beta", "active tab"],
  ["com.google.chrome.dev", "active tab"],
  ["com.google.chrome.canary", "active tab"],
  ["com.brave.browser", "active tab"],
  ["com.microsoft.edgemac", "active tab"],
  ["com.vivaldi.vivaldi", "active tab"],
  ["com.operasoftware.opera", "active tab"],
  ["company.thebrowser.browser", "active tab"], // Arc
]);

const UNAVAILABLE = Object.freeze({ supported: false, app: null, host: null });

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @returns {Promise<T | typeof UNAVAILABLE>}
 */
function withTimeout(promise, ms) {
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {Promise<typeof UNAVAILABLE>} */
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(UNAVAILABLE), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * @param {unknown} out - osascript's stdout
 * @returns {{ id: string, name: string } | null}
 */
function parseFrontmost(out) {
  // "com.apple.Safari, Safari"
  const text = String(out || "").trim();
  const i = text.indexOf(",");
  if (i < 1) return null;
  const id = text.slice(0, i).trim();
  const name = text.slice(i + 1).trim();
  return id ? { id, name } : null;
}

// The script that asks a browser for its front tab's URL. `application id`
// addresses the already-running frontmost app; no name lookup, no launch.
/** @type {(bundleId: string, tabTerm: string) => string} */
const browserScript = (bundleId, tabTerm) =>
  `tell application id "${bundleId}" to get URL of ${tabTerm} of front window`;

// Thrown when the dictation stopped waiting, or the query is still running
// for an earlier dictation; the query itself is left alone.
const NOT_YET = Object.freeze({ notYet: true });

// → { supported, app: { id, name } | null, host: string | null }
function createContextDetector({
  platform = process.platform,
  exec = execFileAsync,
  timeoutMs = DETECT_TIMEOUT_MS * 3,
  answerMs = DETECT_TIMEOUT_MS,
} = {}) {
  // Queries still running, by key: at most one osascript per question.
  const running = new Map();

  // Run `script` unless the same query is still running; wait up to answerMs
  // for its output. Rejects NOT_YET when the dictation can't have the answer.
  /**
   * @param {string} key
   * @param {string} script
   * @returns {Promise<unknown>}
   */
  function ask(key, script) {
    if (running.has(key)) return Promise.reject(NOT_YET);
    const query = exec(OSASCRIPT, ["-e", script], { timeout: QUERY_TIMEOUT_MS });
    running.set(key, query);
    query
      .then(
        () => {},
        () => {}
      )
      .finally(() => running.delete(key));
    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => reject(NOT_YET), answerMs);
    });
    return Promise.race([query, late]).finally(() => clearTimeout(timer));
  }

  // What ask() rejects with: NOT_YET, or execFileAsync's error (killed on its timeout).
  /** @typedef {{ notYet?: boolean, killed?: boolean }} QueryFailure */
  /** @type {(err: QueryFailure, other: string) => string} */
  const failureKind = (err, other) => (err === NOT_YET ? "still waiting" : err?.killed ? "timeout" : other);

  async function detectMac() {
    let app = null;
    try {
      app = parseFrontmost(await ask("frontmost", FRONTMOST_SCRIPT));
    } catch (err) {
      logger.warn(
        `destination detection unavailable: app (${failureKind(/** @type {QueryFailure} */ (err), "error")})`
      );
      return UNAVAILABLE;
    }
    if (!app) return UNAVAILABLE;
    const tabTerm = BROWSERS.get(app.id.toLowerCase());
    let host = null;
    if (tabTerm) {
      try {
        const out = await ask(`browser:${app.id.toLowerCase()}`, browserScript(app.id, tabTerm));
        host = normalizeHost(String(out || "").trim()) || null;
      } catch (err) {
        // Typically Automation not granted (or not yet answered) for this
        // browser. Not an error for the user: dictation continues on the
        // application rule or default.
        logger.warn(
          `destination detection unavailable: browser host (${failureKind(/** @type {QueryFailure} */ (err), "denied or no window")})`
        );
      }
    }
    return { supported: true, app: { id: app.id, name: app.name }, host };
  }

  return {
    // False where there is nothing to detect (not macOS): the pipeline then
    // settles the take's formatting at once, without waiting a tick.
    supported: platform === "darwin",
    detect() {
      if (platform !== "darwin") return Promise.resolve(UNAVAILABLE);
      return withTimeout(
        detectMac().catch(() => UNAVAILABLE),
        timeoutMs
      );
    },
  };
}

module.exports = { createContextDetector, BROWSERS, DETECT_TIMEOUT_MS, QUERY_TIMEOUT_MS, UNAVAILABLE };
