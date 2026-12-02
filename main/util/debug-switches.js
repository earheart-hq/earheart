// Command-line switches that attach a debugger. Debugging is a development
// feature: a release build exits at once when started with any of them
// (main.js). Development (`npm start`) and the smokes run unpackaged and keep
// them.
//
// The Electron fuses already turn off Node's --inspect family; it is checked
// here as well, together with Chromium's remote debugging switches, which no
// fuse covers.

// Exact names, for app.commandLine.hasSwitch().
const DEBUG_SWITCHES = [
  "remote-debugging-port",
  "remote-debugging-pipe",
  "remote-debugging-address",
  "remote-debugging-io-pipes",
  "inspect",
  "inspect-brk",
  "inspect-port",
  "inspect-brk-node",
  "inspect-publish-uid",
  "js-flags",
];

// Any switch of these families, with or without "=value". Chromium takes
// "--name" and "-name" everywhere, and "/name" on Windows too.
const FAMILY = /^(?:remote-debugging(?:-[\w-]*)?|inspect(?:-[\w-]*)?|js-flags)(?:=|$)/i;

/**
 * The first debugging switch in `argv`, or null.
 * @param {readonly string[]} argv
 * @param {string} [platform]
 * @returns {string|null}
 */
function findDebugSwitch(argv, platform = process.platform) {
  for (const arg of argv) {
    if (typeof arg !== "string") continue;
    const prefix = /^--?/.exec(arg)?.[0] ?? (platform === "win32" && arg.startsWith("/") ? "/" : null);
    if (prefix === null) continue;
    const name = arg.slice(prefix.length);
    if (FAMILY.test(name)) return name.split("=")[0];
  }
  return null;
}

/**
 * Whether this process was started with a debugging switch, by its argv or
 * by what Chromium parsed (app.commandLine).
 * @param {{argv?: readonly string[], platform?: string,
 *   commandLine?: {hasSwitch(name: string): boolean}|null}} [opts]
 * @returns {string|null} the switch found, or null
 */
function debugSwitchIn({ argv = process.argv, platform = process.platform, commandLine = null } = {}) {
  const found = findDebugSwitch(argv, platform);
  if (found) return found;
  for (const name of DEBUG_SWITCHES) {
    if (commandLine?.hasSwitch(name)) return name;
  }
  return null;
}

module.exports = { debugSwitchIn, findDebugSwitch, DEBUG_SWITCHES };
