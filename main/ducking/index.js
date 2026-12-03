// Electron wiring for "lower other audio while recording" (#340): picks this
// platform's backends, keeps the restore marker in userData, reads the two
// audio settings, and answers Settings' `ducking:status`. The lifecycle
// itself lives in ./controller.js; main/main.js feeds it the pipeline's
// capture signal and awaits its restore on quit.

const path = require("node:path");
const electron = require("electron");
const { app } = electron;
const { guardIpc } = require("../ipc-guard");
const settings = require("../settings");
const logger = require("../util/logger");
const { execFileAsync } = require("../util/exec-file");
const { candidates } = require("./backends");
const { createDucker, createFileStore } = require("./controller");

// Per call. The Windows helper's first answer includes starting PowerShell and
// compiling the Core Audio shim (~1–2 s); system_profiler can take a second
// or two; the Linux tools answer at once.
/** @type {Partial<Record<NodeJS.Platform, number>>} */
const TIMEOUT_MS = { win32: 15000, darwin: 10000 };
const MARKER_FILE = "audio-duck.json";

/** @type {ReturnType<typeof createDucker> | null} */
let ducker = null;

function init() {
  const timeout = TIMEOUT_MS[process.platform] ?? 3000;
  /** @type {import("./backends").DuckRun} */
  const run = (cmd, args, opts = {}) =>
    // execFile without an encoding resolves stdout as a string.
    /** @type {Promise<string>} */ (execFileAsync(cmd, args, { timeout, ...opts }));
  ducker = createDucker({
    backends: candidates(process.platform, run, { timeoutMs: timeout }),
    store: createFileStore(path.join(app.getPath("userData"), MARKER_FILE)),
    getConfig: () => {
      const audio = settings.peek().audio || {};
      return { enabled: audio.duckOtherAudio, levelPercent: audio.duckLevelPercent };
    },
    logger,
  });
  const ipcMain = guardIpc(electron.ipcMain);
  // Set just above and never cleared.
  ipcMain.handle("ducking:status", () => /** @type {ReturnType<typeof createDucker>} */ (ducker).getStatus());
  ducker.recover();
  // Probe the tool (and start the Windows helper) now, not at the first take.
  ducker.prepare();
  return ducker;
}

const live = () => ducker;

module.exports = {
  init,
  /**
   * @param {string} owner
   * @param {boolean} on
   */
  setCapturing: (owner, on) => live()?.setCapturing(owner, on),
  refresh: () => live()?.refresh(),
  holding: () => !!live()?.holding(),
  /** @param {number} [ms] */
  shutdown: (ms) => live()?.shutdown(ms) ?? Promise.resolve(),
  close: () => live()?.close(),
};
