// What Earheart is doing, published as a small file in userData so a local
// controller (the Stream Deck plugin, streamdeck/) can show it. The CLI flags
// (`--toggle`, `--pause`, …) only go one way, and opening a port for this would
// add a network surface; a file the same user can already read adds none.
//
// The file never carries audio, text or model names. It holds:
//   - the coarse dictation phase and when it began, the app's pid (a reader
//     treats a file whose pid is gone as "not running", which covers a crash)
//     and version;
//   - `models`: for speech and cleanup, built-in or remote and whether the
//     built-in model is in memory; when idle unloading will free them, and the
//     idle window;
//   - `usage`: the counts Settings → Usage shows (takes, words, speaking time
//     for today, the last 7 days and in total; streak; words per minute; time
//     saved). Absent when usage stats are turned off.
//
// A change is written a turn later, coalesced, and only when the contents
// changed, so a press never waits on the disk. The file is removed on quit.
//
// streamdeck/<uuid>.sdPlugin/bin/status.js parses this format;
// test/status-file.test.js checks that the two agree.

const FILE_NAME = "status.json";
const SCHEMA = 1;
// How often the model state is looked at: a model can load or unload without a
// phase change (a Settings test, a worker crash, the idle unload itself).
const POLL_MS = 5000;
const WEEK_DAYS = 7;
// How long after the unload deadline to look again: the unload itself takes a
// moment (the workers exit).
const UNLOAD_GRACE_MS = 500;

/** @typedef {"idle" | "recording" | "processing"} Phase */
/**
 * @typedef {{
 *   stt: { engine: "builtin" | "remote", loaded: boolean },
 *   cleanup: { engine: "builtin" | "remote" | "off", loaded: boolean },
 *   unloadAt: number | null,
 *   idleUnloadMinutes: number,
 * }} ModelsInfo
 * @typedef {{ takes: number, words: number, speechMs: number }} Counts
 * @typedef {{
 *   today: Counts,
 *   week: (Counts & { date: string })[],
 *   totals: Counts,
 *   streak: { current: number, longest: number },
 *   avgWpm: number | null,
 *   timeSavedMs: number | null,
 * }} UsageInfo
 * @typedef {{ models?: ModelsInfo | null, usage?: UsageInfo | null }} Extras
 */

/**
 * @param {{
 *   file: string,
 *   pid?: number,
 *   version?: string,
 *   now?: () => number,
 *   write: (file: string, data: string) => void,
 *   remove: (file: string) => void,
 *   extras?: () => Extras,
 *   defer?: (fn: () => void) => void,
 *   setTimer?: (fn: () => void, ms: number) => unknown,
 *   clearTimer?: (handle: any) => void,
 *   onError?: (err: Error) => void,
 * }} deps
 */
function createStatusFile({
  file,
  pid = process.pid,
  version = "",
  now = Date.now,
  write,
  remove,
  extras = () => ({}),
  defer = setImmediate,
  setTimer = (fn, ms) => setTimeout(fn, ms).unref(),
  clearTimer = clearTimeout,
  onError = () => {},
}) {
  /** @type {Phase | null} */
  let phase = null;
  let since = 0;
  let scheduled = false;
  let disposed = false;
  let written = "";
  // A look just after the models' unload, so the key doesn't sit on 0:00
  // until the next poll.
  /** @type {unknown} */
  let unloadTimer = null;
  /** @type {number | null} */
  let unloadTimerAt = null;

  /** @param {number | null | undefined} at */
  function watchUnload(at) {
    if (at === unloadTimerAt) return;
    if (unloadTimer !== null) clearTimer(unloadTimer);
    unloadTimer = null;
    unloadTimerAt = null;
    if (typeof at !== "number" || disposed) return;
    unloadTimerAt = at;
    unloadTimer = setTimer(
      () => {
        unloadTimer = null;
        unloadTimerAt = null;
        schedule();
      },
      Math.max(0, at - now()) + UNLOAD_GRACE_MS
    );
  }

  function flush() {
    scheduled = false;
    if (disposed || phase === null) return;
    /** @type {Extras} */
    let more = {};
    try {
      more = extras() || {};
    } catch (err) {
      // The phase still goes out; the sections are left out this time.
      onError(/** @type {Error} */ (err));
    }
    /** @type {Record<string, unknown>} */
    const body = { app: "earheart", schema: SCHEMA, pid, version, phase, since };
    if (more.models) body.models = more.models;
    watchUnload(more.models?.unloadAt);
    if (more.usage) body.usage = more.usage;
    const data = `${JSON.stringify(body)}\n`;
    if (data === written) return;
    try {
      write(file, data);
      written = data;
    } catch (err) {
      onError(/** @type {Error} */ (err));
    }
  }

  function schedule() {
    if (disposed || scheduled) return;
    scheduled = true;
    defer(flush);
  }

  return {
    /** @param {Phase} next */
    set(next) {
      if (disposed || next === phase) return;
      phase = next;
      since = now();
      schedule();
    },
    /** Something in the sections may have changed: write if it did. */
    refresh: schedule,
    /** Remove the file: the app is quitting. */
    dispose() {
      if (disposed) return;
      disposed = true;
      if (unloadTimer !== null) clearTimer(unloadTimer);
      unloadTimer = null;
      try {
        remove(file);
      } catch (err) {
        onError(/** @type {Error} */ (err));
      }
    },
  };
}

/**
 * The `models` section from the settings, what the engines hold and the
 * pipeline's idle-unload deadline. Loaded flags only: a model's label can be a
 * name the user typed, which stays out of the file.
 * @param {{
 *   cfg: { stt?: { engine?: string }, cleanup?: { engine?: string, enabled?: boolean }, engines?: { idleUnloadMinutes?: number } },
 *   loaded: { stt: string | null, cleanup: string | null },
 *   unloadAt: number | null,
 * }} input
 * @returns {ModelsInfo}
 */
function modelsInfo({ cfg, loaded, unloadAt }) {
  const sttEngine = cfg.stt?.engine === "remote" ? "remote" : "builtin";
  const cleanupEngine =
    cfg.cleanup?.enabled === false ? "off" : cfg.cleanup?.engine === "remote" ? "remote" : "builtin";
  const stt = { engine: sttEngine, loaded: Boolean(loaded.stt) };
  const cleanup = { engine: cleanupEngine, loaded: Boolean(loaded.cleanup) };
  const minutes = cfg.engines?.idleUnloadMinutes;
  return {
    stt: /** @type {ModelsInfo["stt"]} */ (stt),
    cleanup: /** @type {ModelsInfo["cleanup"]} */ (cleanup),
    // A deadline with nothing loaded frees nothing: leave it out.
    unloadAt: stt.loaded || cleanup.loaded ? unloadAt : null,
    idleUnloadMinutes: Number.isFinite(minutes) ? /** @type {number} */ (minutes) : 0,
  };
}

/**
 * The `usage` section from main/usage.js's summary (newest day first).
 * @param {IpcUsageSummary} summary
 * @returns {UsageInfo}
 */
function usageInfo(summary) {
  /** @param {{ takes: number, words: number, speechMs: number }} b */
  const counts = (b) => ({ takes: b.takes, words: b.words, speechMs: b.speechMs });
  const week = summary.days.slice(0, WEEK_DAYS).map((d) => ({ date: d.date, ...counts(d) }));
  return {
    today: week[0] ? counts(week[0]) : { takes: 0, words: 0, speechMs: 0 },
    week,
    totals: counts(summary.totals),
    streak: { current: summary.streak.current, longest: summary.streak.longest },
    avgWpm: summary.avgWpm,
    timeSavedMs: summary.timeSavedMs,
  };
}

/** @type {ReturnType<typeof createStatusFile> | null} */
let live = null;
/** @type {NodeJS.Timeout | null} */
let poll = null;

// Electron wiring: the file in userData, replaced atomically, fed by the engines,
// the pipeline and the usage counts. main/main.js calls these; the factory and
// the two section builders above are what the tests drive.
function init() {
  const fs = require("node:fs");
  const path = require("node:path");
  const { app } = require("electron");
  const logger = require("./util/logger");
  const { writeFileAtomic } = require("./util/atomic-write");
  const settings = require("./settings");
  const engines = require("./engines");
  const pipeline = require("./pipeline");
  const usage = require("./usage");
  live = createStatusFile({
    file: path.join(app.getPath("userData"), FILE_NAME),
    version: app.getVersion(),
    // Replaced whole, but not forced to disk: it only matters while the app
    // runs, and is removed on quit.
    write: (file, data) => writeFileAtomic(file, data, { durable: false }),
    remove: (file) => fs.rmSync(file, { force: true }),
    extras: () => {
      const cfg = settings.peek();
      return {
        models: modelsInfo({ cfg, loaded: engines.loadedModels(), unloadAt: pipeline.unloadAt() }),
        usage:
          cfg.usage?.enabled === false
            ? null
            : usageInfo(usage.summary({ days: WEEK_DAYS, typingWpm: cfg.usage?.typingWpm })),
      };
    },
    onError: (err) => logger.warn(`status file: ${err.message}`),
  });
  usage.onChanged(() => live?.refresh());
  // Cheap: reads in-memory state, and writes only when something changed.
  poll = setInterval(() => live?.refresh(), POLL_MS);
  poll.unref();
}

module.exports = {
  createStatusFile,
  modelsInfo,
  usageInfo,
  FILE_NAME,
  SCHEMA,
  init,
  /** @param {Phase} phase */
  set: (phase) => live?.set(phase),
  refresh: () => live?.refresh(),
  dispose: () => {
    if (poll) clearInterval(poll);
    poll = null;
    live?.dispose();
  },
};
