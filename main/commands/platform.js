// The native edges of a voice command (#344): copy the selection in another
// app, wait for the hotkey's modifier keys to come up, fingerprint the focused
// window, and ask whether a secure text field has the keyboard.
//
// Everything is an exec of a platform tool (osascript, PowerShell, xdotool,
// wtype, ydotool), injectable so main/commands/selection.js and session.js are
// testable without an OS. None of it can be proven by CI: it is checked by
// hand per OS (docs/commands.md has the matrix and what has been tried).
//
// What each OS can honestly do:
//   macOS    copy + modifiers + app fingerprint + secure-input check
//   Windows  copy + modifiers + window fingerprint (secure fields NOT detectable)
//   X11      PRIMARY selection, else copy + window fingerprint (xdotool);
//            modifiers are cleared by the tool
//   Wayland  PRIMARY selection only (no keystroke: the focused window can't be
//            identified, so it could be a terminal); a result can only be
//            copied, never applied
//
// Ctrl+C in a terminal is SIGINT: it would kill the agent or dev server the
// user is talking to. So a copy keystroke is only sent to a window that can
// be identified and that the copy guard (isTerminal, main/util/focus-target.js)
// does not take for a terminal (copyTarget). That guard is a deny-list (names,
// Windows console window classes, name patterns), not proof: a terminal it
// doesn't recognise still gets the keystroke. A window that can't be
// identified gets none. The send then checks that the window probed still has
// the keyboard (sendCopy with copyTarget's answer; on Windows inside the same
// PowerShell, right before SendKeys), since the clipboard settle and the
// modifier wait in between can take seconds. Ctrl+Shift+C is no way out:
// xterm, urxvt and st pass it through as ^C, and browsers open DevTools on
// it. macOS is exempt: Cmd+C never reaches a terminal's program.

const fs = require("node:fs");
const { execFileAsync } = require("../util/exec-file");
const deliver = require("../output/deliver");
const {
  isTerminal,
  x11Window: readX11Window,
  macSecureInputActive,
  WINDOWS_TERMINAL_CLASSES,
} = require("../util/focus-target");
const { OSASCRIPT, powershellPath, powershellArgs } = require("../util/system-tools");

const MODIFIER_WAIT_MS = 1500;

/**
 * Runs a platform tool and resolves to its stdout (main/util/exec-file.js
 * execFileAsync, or a test's stand-in).
 *
 * @typedef {(cmd: string, args: string[], options?: {timeout?: number, signal?: AbortSignal}) => Promise<string>} Exec
 */

/**
 * How execFileAsync rejects (`killed`: timed out, `aborted`: the signal), and
 * sendCopy's `notSent` refusal.
 *
 * @typedef {Error & {killed?: boolean, aborted?: boolean, notSent?: string}} ExecError
 */

/**
 * copyTarget's answer: `window` (when ok) is the probed window for sendCopy's
 * re-check, `reason` (when not) why no copy may be sent. One shape rather than
 * a union: without strictNullChecks, `if (!t.ok)` does not narrow a union.
 *
 * @typedef {{ok: boolean, window?: string, reason?: "terminal" | "unknown"}} CopyTarget
 */

/** @param {number} ms */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// The scripts below are multi-line with embedded quotes: powershellArgs sends
// them encoded, so argv quoting can't mangle them.
/** @type {(exec: Exec, script: string, opts: {timeout?: number, signal?: AbortSignal}) => Promise<string>} */
const powershell = (exec, script, opts) => exec(powershellPath(), powershellArgs(script), opts);

// macOS: the frontmost app as "pid|name". `unix id` is an integer, and in
// AppleScript integer & text makes a list ({123, "|", "Finder"}, printed
// "123, |, Finder"), so it is made text before the join.
const MAC_FINGERPRINT_SCRIPT =
  'tell application "System Events" to get ((unix id of first application process whose frontmost is true) as text) & "|" & (name of first application process whose frontmost is true)';

// Windows: block (inside one PowerShell) until Shift/Ctrl/Alt/Win are all up,
// or the deadline. Prints "released" or "held".
/** @param {number} ms */
const WIN_MODIFIER_SCRIPT = (ms) => `
Add-Type -Namespace E -Name K -MemberDefinition '[DllImport("user32.dll")] public static extern short GetAsyncKeyState(int k);'
$deadline = [DateTime]::UtcNow.AddMilliseconds(${ms})
do {
  $down = $false
  foreach ($k in 0x10,0x11,0x12,0x5B,0x5C) { if ([E.K]::GetAsyncKeyState($k) -band 0x8000) { $down = $true } }
  if (-not $down) { 'released'; exit }
  Start-Sleep -Milliseconds 25
} while ([DateTime]::UtcNow -lt $deadline)
'held'
`;

// macOS: the same wait through AppKit (NSEvent.modifierFlags is process-wide).
/** @param {number} ms */
const MAC_MODIFIER_SCRIPT = (ms) => `
ObjC.import('AppKit');
var mask = 0x20000 | 0x40000 | 0x80000 | 0x100000;
var left = ${ms};
while ((Number($.NSEvent.modifierFlags) & mask) !== 0 && left > 0) { $.NSThread.sleepForTimeInterval(0.025); left -= 25; }
((Number($.NSEvent.modifierFlags) & mask) === 0) ? 'released' : 'held';
`;

// Windows: the foreground window as "hwnd|pid|process|class". The class
// (GetClassName) is what tells a console apart: a conhost console reports the
// program it launched as its process (ubuntu, python, ssh…).
const WIN_COPY_TARGET_SCRIPT = `
Add-Type -Namespace E -Name T -MemberDefinition '[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid); [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, System.Text.StringBuilder s, int n);'
$h = [E.T]::GetForegroundWindow(); $p = 0; [void][E.T]::GetWindowThreadProcessId($h, [ref]$p)
$c = New-Object System.Text.StringBuilder 256; [void][E.T]::GetClassName($h, $c, 256)
"$($h.ToInt64())|$p|$((Get-Process -Id $p -ErrorAction SilentlyContinue).ProcessName)|$($c.ToString())"`;

// Windows: the copy, sent only if the window copyTarget probed (`hwnd`, digits
// only) still has the keyboard and is not a console window, checked in the
// same script right before SendKeys. Prints "sent", "moved" or "terminal".
/** @param {string} hwnd */
const WIN_GUARDED_COPY_SCRIPT = (hwnd) => `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -Namespace E -Name C -MemberDefinition '[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, System.Text.StringBuilder s, int n);'
$h = [E.C]::GetForegroundWindow()
if ($h.ToInt64() -ne ${hwnd}) { 'moved'; exit }
$c = New-Object System.Text.StringBuilder 256; [void][E.C]::GetClassName($h, $c, 256)
if (@(${WINDOWS_TERMINAL_CLASSES.map((c) => `'${c}'`).join(",")}) -contains $c.ToString()) { 'terminal'; exit }
[System.Windows.Forms.SendKeys]::SendWait('^c')
'sent'
`;

// A copy keystroke the send itself held back: `notSent` is "terminal",
// "focus-moved" (another window has the keyboard now) or "unknown".
/** @param {string} reason */
const notSent = (reason) => Object.assign(new Error(`Copy not sent (${reason})`), { notSent: reason });

// Electron's PRIMARY selection, loaded lazily so plain-node tests never touch it.
// Electron 44+ exposes it as clipboard.selection, with a Promise-returning
// readText(); readText("selection") would read CLIPBOARD.
const electronPrimary = () => require("electron").clipboard.selection.readText();

/**
 * @param {object} [deps]
 * @param {NodeJS.Platform} [deps.platform]
 * @param {Exec} [deps.exec]
 * @param {() => boolean} [deps.wayland]
 * @param {(cmd: string) => boolean} [deps.hasCommand]
 * @param {() => boolean} [deps.accessibilityTrusted]
 * @param {() => Promise<string>} [deps.readPrimary] the PRIMARY selection's text
 * @param {typeof fs.readFileSync} [deps.readFile]
 */
function createPlatform({
  platform = process.platform,
  exec = execFileAsync,
  wayland = deliver.isWayland,
  hasCommand = deliver.commandExists,
  accessibilityTrusted = deliver.accessibilityTrusted,
  readPrimary = electronPrimary,
  readFile = fs.readFileSync,
} = {}) {
  const x11 = platform === "linux" && !wayland() && hasCommand("xdotool");

  // The Linux copy candidates, in the order paste uses: Wayland tools first.
  function linuxCopyCommands() {
    /** @type {[cmd: string, args: string[]][]} */
    const out = [];

    if (wayland()) {
      out.push(["wtype", ["-M", "ctrl", "-k", "c", "-m", "ctrl"]]);
      // 29 = LeftCtrl, 46 = C
      out.push(["ydotool", ["key", "29:1", "46:1", "46:0", "29:0"]]);
    }
    out.push(["xdotool", ["key", "--clearmodifiers", "ctrl+c"]]);
    return out.filter(([cmd]) => hasCommand(cmd));
  }

  /** Whether a selection can be captured here at all, and if not why. */
  function captureSupport() {
    if (platform === "darwin") {
      return accessibilityTrusted()
        ? { ok: true }
        : {
            ok: false,
            reason: "Accessibility permission is off for Earheart (Settings ▸ General ▸ Fix auto-paste permission)",
          };
    }
    if (platform === "win32") return { ok: true };
    return linuxCopyCommands().length
      ? { ok: true }
      : { ok: false, reason: "Install wtype, ydotool or xdotool to read the selection" };
  }

  /** Whether the focused window can be told apart later (what Apply needs). */
  function fingerprintSupport() {
    if (platform === "darwin") return { ok: true, grain: "app" };
    if (platform === "win32") return { ok: true, grain: "window" };
    if (x11) return { ok: true, grain: "window" };
    return { ok: false, reason: "This desktop cannot identify the focused window, so results can only be copied" };
  }

  /**
   * The PRIMARY selection (the text last selected, on X11 and on Wayland
   * compositors with primary-selection), read with no keystroke and without
   * touching the clipboard. Resolves to null where there is no such thing.
   * @returns {Promise<string|null>}
   */
  async function primarySelection() {
    if (platform !== "linux" || typeof readPrimary !== "function") return null;
    try {
      const text = await readPrimary();
      return typeof text === "string" ? text : null;
    } catch {
      return null;
    }
  }

  // The X11 focused window's id and its WM_CLASS names and process name.
  /** @param {AbortSignal} [signal] */
  const x11Window = (signal) => readX11Window({ exec, hasCommand, readFile }, signal);

  // Windows: the foreground window's handle, process and class, or null.
  /** @param {AbortSignal} [signal] */
  async function winForeground(signal) {
    const out = await powershell(exec, WIN_COPY_TARGET_SCRIPT, { timeout: 8000, signal });
    const [hwnd = "", , processName = "", cls = ""] = String(out).trim().split("|");
    return /^\d+$/.test(hwnd) && hwnd !== "0" ? { hwnd, processName, cls } : null;
  }

  /**
   * Whether a copy keystroke may be sent to the focused window, and which
   * window that is (`window`, for sendCopy's re-check). Sent only where the
   * window can be identified and the copy guard (isTerminal, a deny-list)
   * doesn't take it for a terminal, or on macOS, where Cmd+C is never an
   * interrupt. On Windows the window class must be readable: it is what
   * tells a console apart. Otherwise `reason` is "terminal" or "unknown".
   * @param {AbortSignal} [signal]
   * @returns {Promise<CopyTarget>}
   */
  async function copyTarget(signal) {
    if (platform === "darwin") return { ok: true };
    /** @type {string[]} */
    let names = [];
    let window = "";
    try {
      if (platform === "win32") {
        const found = await winForeground(signal);
        if (found?.cls) {
          names = [found.processName, found.cls];
          window = found.hwnd;
        }
      } else if (x11) {
        ({ id: window, names } = await x11Window(signal));
      }
    } catch (err) {
      if (signal?.aborted || /** @type {ExecError} */ (err).aborted) throw err;
    }
    if (!window || !names.some(Boolean)) return { ok: false, reason: "unknown" };
    if (isTerminal(names)) return { ok: false, reason: "terminal" };
    return { ok: true, window };
  }

  /**
   * Send the copy chord. With copyTarget's answer (`target.window`), on
   * Windows and X11 it is sent only while that window still has the
   * keyboard; otherwise it rejects with `notSent` set ("focus-moved",
   * "terminal" or "unknown") and nothing was typed.
   * @param {AbortSignal} [signal]
   * @param {{window?: string}} [target]
   */
  async function sendCopy(signal, target) {
    const window = target?.window;
    if (platform === "darwin") {
      await exec(OSASCRIPT, ["-e", 'tell application "System Events" to keystroke "c" using command down'], {
        timeout: 5000,
        signal,
      });
    } else if (platform === "win32") {
      if (window === undefined) {
        await powershell(
          exec,
          "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('^c')",
          { timeout: 5000, signal }
        );
        return;
      }
      // Only digits reach the script.
      if (!/^\d+$/.test(String(window))) throw notSent("unknown");
      const out = String(
        // As long as the probe: it compiles the same kind of P/Invoke type.
        await powershell(exec, WIN_GUARDED_COPY_SCRIPT(String(window)), { timeout: 8000, signal })
      ).trim();
      if (out === "sent") return;
      throw notSent(out === "moved" ? "focus-moved" : out === "terminal" ? "terminal" : "unknown");
    } else {
      if (window !== undefined) {
        if (!x11) throw notSent("unknown");
        let now;
        try {
          now = String(await exec("xdotool", ["getactivewindow"], { timeout: 3000, signal })).trim();
        } catch (err) {
          if (signal?.aborted || /** @type {ExecError} */ (err).aborted) throw err;
          throw notSent("unknown");
        }
        if (now !== String(window)) throw notSent("focus-moved");
      }
      let last = null;
      for (const [cmd, args] of linuxCopyCommands()) {
        try {
          await exec(cmd, args, { timeout: 5000, signal });
          return;
        } catch (err) {
          if (signal?.aborted || /** @type {ExecError} */ (err).aborted) throw err;
          last = err;
        }
      }
      throw last || new Error("No keystroke tool found");
    }
  }

  /**
   * Resolve true once no modifier key is held, false if one still is after
   * `ms`. Where the OS can't be asked (Linux), a short fixed wait stands in
   * and the keystroke tool clears the rest.
   * @param {number} [ms]
   * @param {AbortSignal} [signal]
   */
  async function waitForModifiersReleased(ms = MODIFIER_WAIT_MS, signal) {
    try {
      if (platform === "win32") {
        const out = await powershell(exec, WIN_MODIFIER_SCRIPT(ms), { timeout: ms + 4000, signal });
        return String(out).trim() === "released";
      }
      if (platform === "darwin") {
        const out = await exec(OSASCRIPT, ["-l", "JavaScript", "-e", MAC_MODIFIER_SCRIPT(ms)], {
          timeout: ms + 4000,
          signal,
        });
        return String(out).trim() === "released";
      }
    } catch (err) {
      if (signal?.aborted || /** @type {ExecError} */ (err).aborted) throw err;
      return true; // can't ask: go on, the copy itself will report a failure
    }
    await sleep(250);
    return true;
  }

  /**
   * The focused window's identity, or null when it can't be read.
   * @param {AbortSignal} [signal]
   * @returns {Promise<{id: string, label: string} | null>}
   */
  async function fingerprint(signal) {
    try {
      if (platform === "darwin") {
        const out = await exec(OSASCRIPT, ["-e", MAC_FINGERPRINT_SCRIPT], { timeout: 5000, signal });
        const [pid, ...name] = String(out).trim().split("|");
        return pid ? { id: `mac:${pid}`, label: name.join("|") } : null;
      }
      if (platform === "win32") {
        const out = await powershell(
          exec,
          `
Add-Type -Namespace E -Name W -MemberDefinition '[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid);'
$h = [E.W]::GetForegroundWindow(); $p = 0; [void][E.W]::GetWindowThreadProcessId($h, [ref]$p)
"$($h.ToInt64())|$p|$((Get-Process -Id $p -ErrorAction SilentlyContinue).ProcessName)"`,
          { timeout: 8000, signal }
        );
        const [hwnd, pid, name] = String(out).trim().split("|");
        return hwnd && hwnd !== "0" ? { id: `win:${hwnd}:${pid}`, label: name || "" } : null;
      }
      if (x11) {
        const id = String(await exec("xdotool", ["getactivewindow"], { timeout: 3000, signal })).trim();
        if (!id) return null;
        let label = "";
        try {
          label = String(await exec("xdotool", ["getwindowname", id], { timeout: 3000, signal })).trim();
        } catch {
          /* label is cosmetic */
        }
        return { id: `x11:${id}`, label };
      }
    } catch (err) {
      if (signal?.aborted || /** @type {ExecError} */ (err).aborted) throw err;
    }
    return null;
  }

  /**
   * True when a secure text field is known to have the keyboard. Only macOS
   * reports this; elsewhere the answer is always false, which means "not
   * known", not "safe".
   * @param {AbortSignal} [signal]
   */
  async function secureInputActive(signal) {
    if (platform !== "darwin") return false;
    return macSecureInputActive(exec, signal);
  }

  return {
    captureSupport,
    fingerprintSupport,
    primarySelection,
    copyTarget,
    sendCopy,
    waitForModifiersReleased,
    fingerprint,
    secureInputActive,
  };
}

module.exports = {
  createPlatform,
  isTerminal,
  MODIFIER_WAIT_MS,
  MAC_FINGERPRINT_SCRIPT,
  WIN_COPY_TARGET_SCRIPT,
  WIN_GUARDED_COPY_SCRIPT,
};
