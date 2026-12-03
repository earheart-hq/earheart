// File logger for the main process. Errors and warnings are appended to a log
// file under Electron's standard logs directory, so a failure is recoverable
// after the fact — in a packaged app there is no console to watch. Everything is
// mirrored to the console too, so `npm start` still shows it inline.
//
// Logging is strictly best-effort: a failure to open or write the file must
// never throw into a caller or crash startup.

const fs = require("node:fs");
const path = require("node:path");

/** @type {string | null} */
let logPath = null;
let ready = false;
let handlersInstalled = false;

// Keep the file bounded without pulling in a rotation dependency: when it has
// grown past this, the previous log is rolled to `.1` (one generation kept)
// before the next line is appended.
const MAX_BYTES = 5 * 1024 * 1024;

// app.getPath("logs") is the platform's conventional logs location
// (~/.config/<app>/logs on Linux, ~/Library/Logs/<app> on macOS,
// %APPDATA%\<app>\logs on Windows). Fall back to userData, then cwd, so the
// logger degrades gracefully if a path can't be resolved. `own`: the directory
// is the app's, so its permissions are ours to set (never the cwd's).
function resolveDir() {
  try {
    const { app } = require("electron");
    try {
      return { dir: app.getPath("logs"), own: true };
    } catch {
      return { dir: app.getPath("userData"), own: true };
    }
  } catch {
    return { dir: process.cwd(), own: false };
  }
}

// The log records paths, model and repo names, hotkeys and service error text,
// so it is owner-only, like settings, history and recordings: 0700 for its
// directory, 0600 for the file. A mode passed at creation covers new files;
// this tightens what an earlier release created under the umask. Best effort.
/**
 * @param {string} target
 * @param {number} mode
 */
function ownerOnly(target, mode) {
  if (process.platform === "win32") return;
  try {
    fs.chmodSync(target, mode);
  } catch {
    // Not there yet, or not ours to change: never block logging on it.
  }
}

/**
 * @param {string} file
 * @param {number} [maxBytes]
 */
function rotateIfLarge(file, maxBytes = MAX_BYTES) {
  try {
    if (fs.statSync(file).size <= maxBytes) return;
    // rename replaces an existing destination on every platform Node supports
    // (libuv uses MOVEFILE_REPLACE_EXISTING on Windows), so the previous
    // generation is swapped out in one step — never removed ahead of a rename
    // that might then fail and leave nothing retained.
    fs.renameSync(file, `${file}.1`);
  } catch {
    // No existing file, or the rename failed — not worth blocking startup on.
  }
}

// An Error's stack leaves out its cause, which is where a wrapped error keeps
// the technical reason (transport-error.js, deliver.js). Follow the chain a few
// levels, so the log has it and a cause that points back at itself stops.
const CAUSE_DEPTH = 3;

/**
 * @param {Error} err
 * @param {number} [depth]
 * @returns {string}
 */
function fmtError(err, depth = 0) {
  const text = err.stack || err.message;
  if (err.cause === undefined || depth >= CAUSE_DEPTH) return text;
  const cause = err.cause instanceof Error ? fmtError(err.cause, depth + 1) : fmt(err.cause);
  return `${text}\nCaused by: ${cause}`;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function fmt(value) {
  if (value instanceof Error) return fmtError(value);
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * @param {"ERROR" | "WARN" | "INFO"} level
 * @param {unknown[]} args
 */
function write(level, args) {
  const body = args.map(fmt).join(" ");
  // Mirror to the console (dev visibility), preserving the existing prefix.
  const console_ = level === "ERROR" ? console.error : level === "WARN" ? console.warn : console.log;
  console_(`[earheart] ${body}`);
  // Best-effort append to the file. Synchronous so an error is on disk before
  // the next line runs — a crash right after logging still keeps the record.
  try {
    if (ready) {
      // ready is only set once logPath is.
      rotateIfLarge(/** @type {string} */ (logPath));
      fs.appendFileSync(/** @type {string} */ (logPath), `${new Date().toISOString()} [${level}] ${body}\n`, {
        mode: 0o600,
      });
    }
  } catch {
    // Never let logging throw into the caller.
  }
}

// Open the log file and start capturing escaped errors. Safe to call more than
// once; only the first call has any effect. Call after the app is ready so the
// logs path resolves.
function init() {
  if (!ready) {
    try {
      const { dir, own } = resolveDir();
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (own) ownerOnly(dir, 0o700);
      logPath = path.join(dir, "earheart.log");
      rotateIfLarge(logPath);
      ownerOnly(logPath, 0o600);
      ownerOnly(`${logPath}.1`, 0o600);
      ready = true;
    } catch (err) {
      console.warn(`[earheart] file logging unavailable: ${/** @type {Error} */ (err).message}`);
    }
  }
  if (!handlersInstalled) {
    handlersInstalled = true;
    // Catch anything that escapes a try/catch. We log rather than exit: this is
    // a tray app, and silently dropping the user into a dead state is worse than
    // recording the fault and staying up.
    process.on("uncaughtException", (err) => write("ERROR", ["uncaughtException:", err]));
    process.on("unhandledRejection", (reason) => write("ERROR", ["unhandledRejection:", reason]));
  }
  if (logPath) write("INFO", [`logging to ${logPath}`]);
  return logPath;
}

module.exports = {
  init,
  /** @type {(...args: unknown[]) => void} */
  error: (...args) => write("ERROR", args),
  /** @type {(...args: unknown[]) => void} */
  warn: (...args) => write("WARN", args),
  /** @type {(...args: unknown[]) => void} */
  info: (...args) => write("INFO", args),
  getLogPath: () => logPath,
  rotateIfLarge,
};
