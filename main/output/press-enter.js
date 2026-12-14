// Press Enter in the focused app: `earheart --enter`, the Stream Deck Enter
// key. Dictate with one key, read the pasted transcript, then send it with the
// key next to it, without reaching for the keyboard.
//
// The keystroke goes through the same tools as the paste keystroke
// (main/output/deliver.js), so it needs no permission Earheart doesn't already
// hold for auto-paste: System Events on macOS, SendKeys on Windows, and wtype,
// ydotool or xdotool on Linux. There is no terminal or secure-field guard as
// the copy keystroke has (main/commands/platform.js): Enter wherever the
// keyboard is, is the point.
//
// macOS: Enter is never pressed into Earheart. The `earheart --enter` process
// that carries the flag is another Earheart process, and should it take the
// front for a moment, the press waits (up to a second) for the front to go
// back; a click on an Earheart window keeps it there, and then nothing is
// sent. Apps are matched by bundle id, so the two processes count as one.
// Prints "pressed" or "self".

const { execFileAsync } = require("../util/exec-file");
const { OSASCRIPT, powershellPath, powershellArgs } = require("../util/system-tools");
const { commandExists, isWayland } = require("./deliver");
const { OSASCRIPT_TIMEOUT_MS } = require("./mac-permissions");

// key code 36 is Return. Earheart's pid arrives as argv, never spliced in.
const MAC_ENTER_SCRIPT = [
  "on run argv",
  "set ownPid to (item 1 of argv) as integer",
  'tell application "System Events"',
  "set ownId to bundle identifier of first application process whose unix id is ownPid",
  "repeat 20 times",
  "if bundle identifier of first application process whose frontmost is true is not ownId then",
  "key code 36",
  'return "pressed"',
  "end if",
  "delay 0.05",
  "end repeat",
  "end tell",
  'return "self"',
  "end run",
].flatMap((line) => ["-e", line]);

const WIN_ENTER_SCRIPT =
  "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')";

/**
 * The Linux tools to try, in order, as deliver.js tries them for the paste.
 * @param {boolean} wayland
 * @returns {[cmd: string, args: string[]][]}
 */
function linuxCandidates(wayland) {
  /** @type {[string, string[]][]} */
  const list = [];
  if (wayland) {
    list.push(["wtype", ["-k", "Return"]]);
    // 28 = KEY_ENTER
    list.push(["ydotool", ["key", "28:1", "28:0"]]);
  }
  list.push(["xdotool", ["key", "--clearmodifiers", "Return"]]);
  return list;
}

/**
 * @param {object} [deps]
 * @param {NodeJS.Platform} [deps.platform]
 * @param {(cmd: string, args: string[], options?: {timeout?: number}) => Promise<string>} [deps.exec]
 * @param {() => boolean} [deps.wayland]
 * @param {(cmd: string) => boolean} [deps.hasCommand]
 * @param {number} [deps.pid] Earheart's own pid (macOS: never press into it)
 * @returns {Promise<"pressed" | "self">}
 */
async function pressEnter({
  platform = process.platform,
  exec = execFileAsync,
  wayland = isWayland,
  hasCommand = commandExists,
  pid = process.pid,
} = {}) {
  if (platform === "darwin") {
    const out = await exec(OSASCRIPT, [...MAC_ENTER_SCRIPT, String(pid)], { timeout: OSASCRIPT_TIMEOUT_MS });
    return String(out ?? "").trim() === "self" ? "self" : "pressed";
  }
  if (platform === "win32") {
    await exec(powershellPath(), powershellArgs(WIN_ENTER_SCRIPT));
    return "pressed";
  }
  const available = linuxCandidates(wayland()).filter(([cmd]) => hasCommand(cmd));
  if (available.length === 0) throw new Error("No keystroke tool found (install wtype, ydotool or xdotool)");
  let lastErr = null;
  for (const [cmd, args] of available) {
    try {
      await exec(cmd, args);
      return "pressed";
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

module.exports = { pressEnter, MAC_ENTER_SCRIPT };
