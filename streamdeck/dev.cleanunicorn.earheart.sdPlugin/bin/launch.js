// Find the Earheart executable and run it with one of its CLI flags. Earheart
// is single-instance: with the app running, the new process hands its flag to
// it and exits (main/main.js onSecondInstance). With the app closed, it starts
// Earheart; the flag itself only acts on a running app.

const nodeFs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn: nodeSpawn } = require("node:child_process");

/**
 * Where the installers put Earheart, most likely first.
 * @param {{ platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, home?: string }} [opts]
 * @returns {string[]}
 */
function defaultCandidates({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  if (platform === "darwin") {
    return [
      "/Applications/Earheart.app/Contents/MacOS/Earheart",
      path.posix.join(home, "Applications", "Earheart.app", "Contents", "MacOS", "Earheart"),
    ];
  }
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || path.win32.join(home, "AppData", "Local");
    /** @type {string[]} */
    const list = [path.win32.join(local, "Programs", "Earheart", "Earheart.exe")];
    for (const root of [env.ProgramFiles, env["ProgramFiles(x86)"]]) {
      if (root) list.push(path.win32.join(root, "Earheart", "Earheart.exe"));
    }
    return list;
  }
  // Linux (OpenDeck and other Stream Deck hosts): the .deb's binary. An
  // AppImage's name carries its version, so it is set by hand.
  return ["/opt/Earheart/earheart", "/usr/bin/earheart"];
}

/**
 * The executable to run: the path set in the key's settings when there is
 * one, else the first installed default.
 * @param {string | undefined} configured
 * @param {{ candidates?: string[], exists?: (file: string) => boolean }} [opts]
 * @returns {{ ok: true, file: string } | { ok: false, reason: "missing" | "not-found", file?: string }}
 */
function resolveExecutable(configured, { candidates = defaultCandidates(), exists = isFile } = {}) {
  const custom = typeof configured === "string" ? unwrapApp(configured.trim()) : "";
  if (custom) return exists(custom) ? { ok: true, file: custom } : { ok: false, reason: "missing", file: custom };
  const found = candidates.find((file) => exists(file));
  return found ? { ok: true, file: found } : { ok: false, reason: "not-found" };
}

/**
 * A macOS ".app" bundle picked in a file dialog: run the binary inside it.
 * @param {string} file
 */
function unwrapApp(file) {
  const trimmed = file.replace(/[\\/]+$/, "");
  if (!trimmed.endsWith(".app")) return file;
  const name = path.posix.basename(trimmed, ".app");
  return path.posix.join(trimmed, "Contents", "MacOS", name);
}

/** @param {string} file */
function isFile(file) {
  try {
    return nodeFs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * Run `file flag`, detached and without a console, so the plugin neither
 * waits on it nor keeps it alive. Resolves once the process started, rejects
 * if it could not.
 * @param {string} file
 * @param {string} flag
 * @param {{ spawn?: typeof nodeSpawn }} [opts]
 * @returns {Promise<void>}
 */
function run(file, flag, { spawn = nodeSpawn } = {}) {
  return new Promise((resolve, reject) => {
    /** @type {import("node:child_process").ChildProcess} */
    let child;
    try {
      child = spawn(file, [flag], { detached: true, stdio: "ignore", windowsHide: true });
    } catch (err) {
      reject(err);
      return;
    }
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

module.exports = { defaultCandidates, resolveExecutable, unwrapApp, run };
