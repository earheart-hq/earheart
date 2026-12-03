// Where the OS's own tools live, and how a PowerShell script is handed over.
//
// Tools whose location is fixed by the OS are run by absolute path, so a
// binary planted earlier on PATH (or, on Windows, in the working directory,
// which libuv searches) is never the one that gets our keystrokes or reads our
// clipboard (#427). Linux tools (xdotool, wtype, ydotool, pactl, wpctl, xprop)
// stay on PATH: their location varies by distribution.
//
// A multi-line PowerShell script, or one with a double quote in it, travels as
// -EncodedCommand (base64 of UTF-16LE), not -Command: passed as one argv entry
// it would depend on Node's MSVCRT quoting and on Windows PowerShell 5.1
// re-joining and re-parsing its command line, while an encoded script reaches
// the parser byte for byte. A plain one-liner keeps -Command, which survives
// argv as is and is what endpoint security expects to see (a hidden
// powershell.exe with -EncodedCommand on every paste is a classic detection
// pattern). No -ExecutionPolicy flag: execution policy governs script FILES
// (.ps1, profiles, script modules), not a -Command or -EncodedCommand string,
// and a Group Policy setting outranks the flag anyway.

const path = require("node:path");

const OSASCRIPT = "/usr/bin/osascript";

/**
 * Windows PowerShell 5.1, the one every supported Windows ships, by absolute
 * path under %SystemRoot%. A missing SystemRoot (a scrubbed environment)
 * falls back to the default install location rather than to a PATH lookup.
 * Read per call: the environment is the caller's, and tests pass their own.
 * @param {NodeJS.ProcessEnv} [env]
 */
function powershellPath(env = process.env) {
  const root = env.SystemRoot || env.SYSTEMROOT || env.windir || "C:\\Windows";
  return path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

/**
 * A script as PowerShell's -EncodedCommand wants it: base64 of UTF-16LE.
 * @param {string} script
 */
function encodePowerShell(script) {
  return Buffer.from(String(script), "utf16le").toString("base64");
}

// What -Command carries through argv unchanged: one line, no double quote.
const PLAIN_COMMAND = /^[^\r\n"]*$/;

/**
 * The argv that runs `script` in a fresh, non-interactive PowerShell with no
 * profile: -Command for a plain one-liner, -EncodedCommand otherwise. The one
 * way main/ hands a script to PowerShell.
 * @param {string} script
 */
function powershellArgs(script) {
  const text = String(script);
  const base = ["-NoProfile", "-NonInteractive"];
  return PLAIN_COMMAND.test(text) ? [...base, "-Command", text] : [...base, "-EncodedCommand", encodePowerShell(text)];
}

module.exports = { OSASCRIPT, powershellPath, powershellArgs, encodePowerShell };
