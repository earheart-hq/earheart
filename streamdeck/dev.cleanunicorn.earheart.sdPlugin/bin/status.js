// Read the phase Earheart publishes in its data folder (main/status-file.js)
// and say whether the app is running and what it is doing. Pure apart from the
// injected fs and pid check, so test/status-file.test.js and
// test/streamdeck-plugin.test.js can drive it.

const nodeFs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");

const FILE_NAME = "status.json";
const SCHEMA = 1;
const PHASES = new Set(["idle", "recording", "processing"]);

/** @typedef {"idle" | "recording" | "processing"} Phase */
/**
 * @typedef {{ engine: "builtin" | "remote" | "off", loaded: boolean }} Model
 * @typedef {{ stt: Model, cleanup: Model, unloadAt: number | null, idleUnloadMinutes: number }} Models
 * @typedef {{ takes: number, words: number, speechMs: number }} Counts
 * @typedef {{
 *   today: Counts,
 *   week: (Counts & { date: string })[],
 *   totals: Counts,
 *   streak: { current: number, longest: number },
 *   avgWpm: number | null,
 *   timeSavedMs: number | null,
 * }} Usage
 * @typedef {{ running: boolean, phase: Phase | null, version: string | null, models: Models | null, usage: Usage | null, silent?: boolean }} Status
 */

/** @type {Status} */
const NOT_RUNNING = Object.freeze({ running: false, phase: null, version: null, models: null, usage: null });

/**
 * Earheart's process is running, but it writes no status: a version from
 * before the status file (0.61.0 and older). Presses still work; the live keys
 * can only say to update.
 * @type {Status}
 */
const SILENT = Object.freeze({ ...NOT_RUNNING, silent: true });

const ENGINES = new Set(["builtin", "remote", "off"]);

/** @param {unknown} v */
const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
/** @param {unknown} v */
const count = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
/** @param {unknown} v */
const numOrNull = (v) => (v === null ? null : count(v));

/**
 * @param {unknown} raw
 * @returns {Model | null}
 */
function readModel(raw) {
  if (!isObj(raw)) return null;
  const { engine, loaded } = /** @type {Record<string, unknown>} */ (raw);
  if (typeof engine !== "string" || !ENGINES.has(engine) || typeof loaded !== "boolean") return null;
  return { engine: /** @type {Model["engine"]} */ (engine), loaded };
}

/**
 * The `models` section, or null when it is missing or malformed (an older
 * Earheart writes none; that is not "not running").
 * @param {unknown} raw
 * @returns {Models | null}
 */
function readModels(raw) {
  if (!isObj(raw)) return null;
  const r = /** @type {Record<string, unknown>} */ (raw);
  const stt = readModel(r.stt);
  const cleanup = readModel(r.cleanup);
  const minutes = count(r.idleUnloadMinutes);
  const unloadAt = numOrNull(r.unloadAt);
  if (!stt || !cleanup || minutes === null || (r.unloadAt !== null && unloadAt === null)) return null;
  return { stt, cleanup, unloadAt, idleUnloadMinutes: minutes };
}

/**
 * @param {unknown} raw
 * @returns {Counts | null}
 */
function readCounts(raw) {
  if (!isObj(raw)) return null;
  const r = /** @type {Record<string, unknown>} */ (raw);
  const takes = count(r.takes);
  const words = count(r.words);
  const speechMs = count(r.speechMs);
  return takes === null || words === null || speechMs === null ? null : { takes, words, speechMs };
}

/**
 * The `usage` section, or null when missing (stats off) or malformed.
 * @param {unknown} raw
 * @returns {Usage | null}
 */
function readUsage(raw) {
  if (!isObj(raw)) return null;
  const r = /** @type {Record<string, unknown>} */ (raw);
  const today = readCounts(r.today);
  const totals = readCounts(r.totals);
  if (!today || !totals || !Array.isArray(r.week) || !isObj(r.streak)) return null;
  /** @type {Usage["week"]} */
  const week = [];
  for (const d of r.week.slice(0, 7)) {
    const c = readCounts(d);
    const date = isObj(d) ? /** @type {Record<string, unknown>} */ (d).date : null;
    if (!c || typeof date !== "string") return null;
    week.push({ date, ...c });
  }
  const st = /** @type {Record<string, unknown>} */ (r.streak);
  const current = count(st.current);
  const longest = count(st.longest);
  const avgWpm = numOrNull(r.avgWpm);
  const timeSavedMs = numOrNull(r.timeSavedMs);
  if (current === null || longest === null) return null;
  if ((r.avgWpm !== null && avgWpm === null) || (r.timeSavedMs !== null && timeSavedMs === null)) return null;
  return { today, week, totals, streak: { current, longest }, avgWpm, timeSavedMs };
}

/**
 * Electron's userData folders Earheart may use on this platform: the packaged
 * app ("Earheart", its productName) first, then a development run
 * ("earheart", the package name). macOS and Windows compare names without
 * case, so the second is the same folder there.
 * @param {{ platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, home?: string }} [opts]
 * @returns {string[]}
 */
function dataDirs({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  /** @type {string} */
  let base;
  if (platform === "darwin") base = path.posix.join(home, "Library", "Application Support");
  else if (platform === "win32") base = env.APPDATA || path.win32.join(home, "AppData", "Roaming");
  else base = env.XDG_CONFIG_HOME || path.posix.join(home, ".config");
  const join = platform === "win32" ? path.win32.join : path.posix.join;
  return [join(base, "Earheart"), join(base, "earheart")];
}

/** @param {number} pid */
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return /** @type {NodeJS.ErrnoException} */ (err).code === "EPERM";
  }
}

/**
 * The status in one data folder. A missing, unreadable or foreign file, or one
 * whose process is gone (Earheart crashed), reads as not running.
 * @param {string} dir
 * @param {{ fs?: Pick<typeof import("node:fs"), "readFileSync">, alive?: (pid: number) => boolean }} [opts]
 * @returns {Status}
 */
function readStatus(dir, { fs = nodeFs, alive = pidAlive } = {}) {
  /** @type {unknown} */
  let body;
  try {
    body = JSON.parse(fs.readFileSync(path.join(dir, FILE_NAME), "utf8"));
  } catch {
    return NOT_RUNNING;
  }
  if (!body || typeof body !== "object") return NOT_RUNNING;
  const { app, schema, pid, phase, version, models, usage } = /** @type {Record<string, unknown>} */ (body);
  if (app !== "earheart" || schema !== SCHEMA) return NOT_RUNNING;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || !alive(pid)) return NOT_RUNNING;
  if (typeof phase !== "string" || !PHASES.has(phase)) return NOT_RUNNING;
  return {
    running: true,
    phase: /** @type {Phase} */ (phase),
    version: typeof version === "string" ? version : null,
    models: readModels(models),
    usage: readUsage(usage),
  };
}

/**
 * The first data folder whose status says Earheart is running, else not running.
 * @param {string[]} dirs
 * @param {Parameters<typeof readStatus>[1]} [opts]
 * @returns {Status}
 */
function readAny(dirs, opts) {
  for (const dir of dirs) {
    const status = readStatus(dir, opts);
    if (status.running) return status;
  }
  return NOT_RUNNING;
}

/**
 * Follow the status: call `onChange` with the current status now and whenever
 * it changes. The folder is watched for the file's replacement, and polled as
 * well, since a watch can miss events and a crash changes nothing on disk.
 * @param {{
 *   dirs: string[],
 *   onChange: (status: Status) => void,
 *   pollMs?: number,
 *   read?: (dirs: string[]) => Status,
 *   watch?: (dir: string, onEvent: () => void) => { close(): void } | null,
 *   probe?: (() => Promise<boolean>) | null,
 *   probeMs?: number,
 *   now?: () => number,
 *   setInterval?: (fn: () => void, ms: number) => unknown,
 *   clearInterval?: (handle: any) => void,
 * }} opts
 */
function follow({
  dirs,
  onChange,
  pollMs = 1500,
  read = readAny,
  watch = watchDir,
  probe = null,
  probeMs = 5000,
  now = Date.now,
  setInterval: every = setInterval,
  clearInterval: stopEvery = clearInterval,
}) {
  /** @type {string} */
  let last = "";
  // With no status file, whether an Earheart process is running anyway (an
  // older version): asked at most every probeMs, answered asynchronously. It
  // takes two answers in a row: a current Earheart has no file for a moment
  // while it starts and after it removes the file on quit, and that isn't
  // the moment to ask for an update.
  const SILENT_AFTER = 2;
  let alive = 0;
  let probedAt = Number.NEGATIVE_INFINITY;
  let probing = false;
  let closed = false;
  function askProbe() {
    if (!probe || probing || now() - probedAt < probeMs) return;
    probing = true;
    probedAt = now();
    probe()
      .catch(() => false)
      .then((running) => {
        probing = false;
        if (closed) return;
        const was = alive >= SILENT_AFTER;
        alive = running ? alive + 1 : 0;
        if (alive >= SILENT_AFTER !== was) check();
      });
  }
  const check = () => {
    let status = read(dirs);
    if (status.running) alive = 0;
    else {
      askProbe();
      if (alive >= SILENT_AFTER) status = SILENT;
    }
    const key = JSON.stringify(status);
    if (key === last) return;
    last = key;
    onChange(status);
  };
  const watchers = dirs.map((dir) => watch(dir, check));
  const timer = every(check, pollMs);
  check();
  return {
    check,
    close() {
      closed = true;
      for (const w of watchers) w?.close();
      stopEvery(timer);
    },
  };
}

/**
 * Whether an Earheart process is running, from the OS's process list: for an
 * Earheart too old to write a status file.
 * @param {{ platform?: NodeJS.Platform, exec?: (file: string, args: string[]) => Promise<string> }} [opts]
 * @returns {Promise<boolean>}
 */
async function earheartProcessRunning({ platform = process.platform, exec = execText } = {}) {
  try {
    if (platform === "win32") {
      const out = await exec("tasklist", ["/FI", "IMAGENAME eq Earheart.exe", "/FO", "CSV", "/NH"]);
      return /"Earheart\.exe"/i.test(out);
    }
    // pgrep exits non-zero (a rejection) when nothing matches.
    await exec("pgrep", ["-x", platform === "darwin" ? "Earheart" : "earheart"]);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string} file
 * @param {string[]} args
 * @returns {Promise<string>}
 */
function execText(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 4000, windowsHide: true }, (err, stdout) =>
      err ? reject(err) : resolve(String(stdout))
    );
  });
}

/**
 * @param {string} dir
 * @param {() => void} onEvent
 */
function watchDir(dir, onEvent) {
  try {
    const watcher = nodeFs.watch(dir, { persistent: false }, (_event, name) => {
      if (!name || String(name) === FILE_NAME) onEvent();
    });
    // A folder deleted while watched: the poll still covers it.
    watcher.on("error", () => watcher.close());
    return watcher;
  } catch {
    // Not created yet (Earheart never ran): the poll covers it.
    return null;
  }
}

module.exports = {
  FILE_NAME,
  SCHEMA,
  NOT_RUNNING,
  SILENT,
  earheartProcessRunning,
  dataDirs,
  readStatus,
  readAny,
  follow,
  pidAlive,
  readModels,
  readUsage,
};
