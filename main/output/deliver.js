// Output delivery: put text into the app the user is working in.
//
// "paste" mode writes the text to the clipboard and simulates the platform
// paste keystroke (Cmd+V / Ctrl+V) in the focused application, optionally
// restoring the previous clipboard contents afterwards — in every format the
// user had there (an image, HTML, RTF, a file copy), not just the plain text.
// "paste-copy" mode pastes the same way but always leaves the transcript on
// the clipboard (never restores the previous contents).
// "clipboard" mode only copies, leaving pasting to the user.
//
// Keystroke simulation per platform:
//   macOS   - osascript (System Events); needs Accessibility permission for
//             the keystroke and Automation permission (Apple Events to System
//             Events) for the packaged app to talk to System Events at all
//   Windows - PowerShell SendKeys
//   Linux   - wtype or ydotool on Wayland, xdotool on X11; if none of those
//             tools exist we degrade to clipboard-only and tell the caller.
//             A terminal emulator gets Ctrl+Shift+V (its paste; Ctrl+V is ^V
//             there), which needs the focused window identified: X11 only.
//
// None of these tools can tell whether the paste landed: they exit 0 when the
// keystroke was sent, not when it was used. On Linux, where a terminal that
// ignores the chord is the common case, plain "paste" skips its restore and
// leaves the transcript on the clipboard, reported as "paste-copy", rather
// than erase the one copy the user could still paste: in a terminal, in an
// editor that may be showing one, and in any window that can't be identified
// (all of Wayland). Keeping the transcript wins over restoring the old
// clipboard. macOS with Secure Input on (a password field, a terminal's Secure
// Keyboard Entry) may drop the keystroke silently: it is still sent, but the
// restore is skipped the same way.
// Windows is not probed: an elevated window ignoring SendKeys goes unnoticed,
// and History is the copy that remains.

const { clipboard, ClipboardItem } = require("electron");
const { isWaylandSession } = require("../util/session");
const { trayOrMenuBar } = require("../util/tray-place");
const { t } = require("../i18n");
const fs = require("node:fs");
const logger = require("../util/logger");
const { execFileAsync } = require("../util/exec-file");
const { OSASCRIPT, powershellPath, powershellArgs } = require("../util/system-tools");
const { terminalKind, x11Identity, macSecureInputActive } = require("../util/focus-target");
const {
  accessibilityTrusted,
  automationStatus,
  resetMacPermission,
  fixPastePermissions,
  checkPastePermissions,
  repairPastePermissions,
  repairPastePermissionsOnce,
  shouldRepairAtStartup,
  MAC_BUNDLE_ID,
  AUTOMATION_DENIED,
  OSASCRIPT_TIMEOUT_MS,
} = require("./mac-permissions");

// The paste keystroke, with one guard in front of it. Clicking the overlay
// (Stop, Finish) used to activate Earheart on macOS (confirmed on a Mac), so
// Cmd+V landed in Earheart and nowhere. The overlay is now a non-activating
// panel (main/windows.js nonActivating()), which should stop that at the
// source; this guard stays as the fallback should a click still activate
// Earheart (an Electron or macOS change). The pipeline passes a target only when the overlay was
// pressed during the take, and the script uses it only when Earheart is the
// frontmost app at paste time: then it hands the front back to that app
// first. A user who switched apps on purpose mid-dictation, including to an
// Earheart window, still gets the paste where they are. Without a target the
// script is the plain keystroke it always was.
// Everything goes through System Events, which the keystroke already needs,
// so this asks for no new permission. Arguments arrive as argv, never spliced
// into the script. Prints "pasted", "restored" (front handed back, then
// pasted) or "lost" (could not hand it back; nothing was typed).
const PASTE_SCRIPT = [
  "on run argv",
  "set ownPid to (item 1 of argv) as integer",
  "set targetId to item 2 of argv",
  'tell application "System Events"',
  'set outcome to "pasted"',
  'if targetId is not "" and (unix id of first application process whose frontmost is true) is ownPid then',
  "try",
  "set frontmost of first application process whose bundle identifier is targetId to true",
  "end try",
  "delay 0.15",
  'if (unix id of first application process whose frontmost is true) is ownPid then return "lost"',
  'set outcome to "restored"',
  "end if",
  'keystroke "v" using command down',
  "end tell",
  "return outcome",
  "end run",
].flatMap((line) => ["-e", line]);

// Bundle ids that are Earheart itself (packaged, or `npm start` under the
// stock Electron bundle). Dictating into Earheart's own window is legitimate;
// there is nothing to hand the front back to.
const SELF_BUNDLE_IDS = new Set([MAC_BUNDLE_ID.toLowerCase(), "com.github.electron"]);

/**
 * A paste tool's failure: execFileAsync's error (`killed` on its timeout,
 * `aborted` on Cancel), abortedError(), or simulatePasteLinux's coded one.
 * @typedef {Error & { killed?: boolean, aborted?: boolean, code?: string }} PasteError
 */

// The app to hand the front back to, or "" for none.
/** @param {string | null | undefined} appId */
function macRestoreTarget(appId) {
  const id = typeof appId === "string" ? appId.trim() : "";
  if (!id || SELF_BUNDLE_IDS.has(id.toLowerCase())) return "";
  return id;
}

// Accessibility is off for this build. Either it was never granted, or the
// app's designated requirement changed — the move from unsigned to
// certificate-signed releases, or a certificate rotation — leaving the old
// grant listed and switched on while this build is untrusted.
const ACCESSIBILITY_OFF = {
  note: "Accessibility permission is off",
  hint: "Accessibility is off for Earheart (an update can reset it) — Settings ▸ General ▸ Fix auto-paste permission",
};

// A paste tool that failed for any other reason. Its own words (a PowerShell
// stack trace, an X11 error, an AppleScript code) mean nothing to the user and
// stay in the log; the text is already on the clipboard, so say how to paste it.
// The overlay card's title and the notification's title already say auto-paste
// failed, so the note doesn't repeat it.
const PASTE_FAILED = {
  note: "Paste it with Ctrl+V",
  hint: "Paste it with Ctrl+V. What the paste tool reported is in Settings ▸ Advanced ▸ Open error log",
};
const MAC_PASTE_FAILED = {
  note: "Paste it with ⌘V",
  hint: "Paste it with ⌘V. What the paste tool reported is in Settings ▸ Advanced ▸ Open error log",
};
// Linux without wtype, ydotool or xdotool: installing one is the fix.
// simulatePasteLinux tags its error with this code; explainPasteError reads it.
const NO_KEYSTROKE_TOOL_CODE = "NO_KEYSTROKE_TOOL";
const NO_KEYSTROKE_TOOL = {
  note: "No keystroke tool found",
  hint: "Install wtype, ydotool or xdotool for auto-paste; until then, paste with Ctrl+V",
};
// macOS Secure Input may drop System Events' keystroke without an error. The
// paste is still sent (it may land), but the transcript stays on the clipboard
// and the card says why. `info` is the card's detail row, not a failure note.
const SECURE_INPUT_INFO = "Secure input on · ⌘V if needed";

/** @param {number} ms */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** @param {string} cmd */
function commandExists(cmd) {
  const dirs = (process.env.PATH || "").split(":");
  return dirs.some((dir) => {
    try {
      fs.accessSync(`${dir}/${cmd}`, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

function isWayland() {
  return isWaylandSession();
}

// An error that says the keystroke was never sent because of Cancel.
const abortedError = () => Object.assign(new Error("Cancelled"), { aborted: true });

// `terminal`: the focused window is a terminal emulator, which pastes on
// Ctrl+Shift+V. Only X11 (xdotool) can tell, so only its chord changes: a
// Wayland session never identifies a window.
/** @param {AbortSignal | undefined} signal */
async function simulatePasteLinux(signal, { terminal = false } = {}) {
  // Each candidate either succeeds or we move on to the next one.
  /** @type {[cmd: string, args: string[]][]} */
  const candidates = [];
  if (isWayland()) {
    // wtype: works on wlroots compositors (Sway, Hyprland, ...)
    candidates.push(["wtype", ["-M", "ctrl", "-k", "v", "-m", "ctrl"]]);
    // ydotool: works anywhere its daemon runs (29 = LeftCtrl, 47 = V)
    candidates.push(["ydotool", ["key", "29:1", "47:1", "47:0", "29:0"]]);
  }
  // X11, or XWayland apps after the Wayland candidates.
  candidates.push(["xdotool", ["key", "--clearmodifiers", terminal ? "ctrl+shift+v" : "ctrl+v"]]);

  const available = candidates.filter(([cmd]) => commandExists(cmd));
  if (available.length === 0) {
    throw Object.assign(new Error("No keystroke tool found (install wtype, ydotool or xdotool)"), {
      code: NO_KEYSTROKE_TOOL_CODE,
    });
  }
  let lastErr = null;
  for (const [cmd, args] of available) {
    // Checked right before each keystroke: Cancel must not be overtaken by a
    // paste into whatever has focus. The signal also kills one in flight.
    if (signal?.aborted) throw abortedError();
    try {
      await execFileAsync(cmd, args, { signal });
      return;
    } catch (err) {
      if (signal?.aborted || /** @type {PasteError} */ (err).aborted) throw err;
      lastErr = err;
    }
  }
  throw lastErr;
}

// Turn the raw osascript failure into something the user can act on. The
// permission errors macOS raises look nothing alike, and both leave the text
// safely on the clipboard, so the overlay note is where the user learns which
// toggle to flip. `note` is one short line (the overlay's detail row shows
// roughly 25 characters before it clips); `hint` is the full instruction, for
// the notification and the log. osascript always prints the numeric code in
// parentheses; the prose around it is localized, so only the code is matched.
/**
 * @param {string | PasteError} err
 * @returns {{ note: string, hint: string }}
 */
function explainMacPasteError(err) {
  const message = typeof err === "string" ? err : err.message;
  // The child was killed by our timeout: nothing on stderr, and almost always
  // because the Automation prompt sat unanswered behind a full-screen app.
  if (typeof err === "object" && err.killed) {
    return {
      note: "Automation prompt not answered",
      hint: "macOS is waiting for you to allow Earheart to control System Events — dictate again and click Allow",
    };
  }
  // -1743 errAEEventNotPermitted: Automation was denied, so osascript never
  // reaches System Events.
  if (AUTOMATION_DENIED.test(message)) {
    return {
      note: "Automation permission is off",
      hint: "Allow Earheart to control System Events under System Settings ▸ Privacy & Security ▸ Automation",
    };
  }
  // 1002: System Events refused the keystroke, which is Accessibility.
  if (/\(1002\)/.test(message)) return ACCESSIBILITY_OFF;
  return MAC_PASTE_FAILED;
}

/**
 * @param {PasteError} err
 * @returns {{ note: string, hint: string }}
 */
function explainPasteError(err) {
  if (process.platform === "darwin") return explainMacPasteError(err);
  if (err.code === NO_KEYSTROKE_TOOL_CODE) return NO_KEYSTROKE_TOOL;
  return PASTE_FAILED;
}

// → "pasted" | "restored" | "lost" on macOS ("lost": no keystroke was sent);
// "pasted" elsewhere. `target` is what pasteTarget() found.
/**
 * @param {AbortSignal | undefined} signal
 * @param {string | null} targetApp
 * @param {{ kind?: string }} [target]
 * @returns {Promise<"pasted" | "restored" | "lost">}
 */
async function simulatePaste(signal, targetApp, target = {}) {
  if (process.platform === "darwin") {
    // The first run can pop the Automation permission dialog, and osascript
    // blocks until the user answers it — give them time to read it. The
    // signal lets Cancel kill the waiting child instead of leaving it to fire
    // Cmd+V into whatever is focused once the dialog is finally answered.
    const out = await execFileAsync(OSASCRIPT, [...PASTE_SCRIPT, String(process.pid), macRestoreTarget(targetApp)], {
      timeout: OSASCRIPT_TIMEOUT_MS,
      signal,
    });
    const outcome = String(out ?? "").trim();
    return outcome === "lost" || outcome === "restored" ? outcome : "pasted";
  } else if (process.platform === "win32") {
    if (signal?.aborted) throw abortedError();
    await execFileAsync(
      powershellPath(),
      powershellArgs("Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('^v')"),
      { signal }
    );
  } else {
    await simulatePasteLinux(signal, { terminal: target.kind === "terminal" });
  }
  return "pasted";
}

// A file copy's references. Since Electron 44 one ClipboardItem writes all
// its MIME types together (checked against Electron 45 under Xvfb; writeText
// still leaves only the text), but a restore keeps the references apart from
// a richer format, as it had to when only writeBuffer() could put them back:
// mixing them is untried on macOS and Windows.
const URI_LIST_FORMAT = "text/uri-list";

// The formats a snapshot keeps, besides any image/*. The platform's raw
// copies of them ("electron application/osclipboard;...") are left out.
const SNAPSHOT_FORMATS = new Set(["text/plain", "text/html", "text/rtf", URI_LIST_FORMAT]);
/** @param {string} format */
const isImageFormat = (format) => format.startsWith("image/");

// The markers password managers put next to a secret they copy, so clipboard
// history skips it and their own timer can clear it (the nspasteboard.org
// convention on macOS, Windows' clipboard-history formats, KDE's hint). A
// restore that dropped them would hand the secret back as an ordinary copy.
// They travel as raw platform formats, which Electron 45 lists and writes as
// `electron application/osclipboard;format="<name>"` (checked under Xvfb with
// x-kde-passwordManagerHint; the macOS and Windows names are untried). Kept
// even when empty: ConcealedType is often set with no data.
const SECRET_MARKERS = [
  "org.nspasteboard.ConcealedType",
  "org.nspasteboard.TransientType",
  "org.nspasteboard.AutoGeneratedType",
  "ExcludeClipboardContentFromMonitorProcessing",
  "CanIncludeInClipboardHistory",
  "CanUploadToCloudClipboard",
  "x-kde-passwordManagerHint",
].map((name) => `electron application/osclipboard;format="${name}"`);
/** @param {string} format */
const isSecretMarker = (format) => SECRET_MARKERS.includes(format);

// How long the target app gets to consume the pasted transcript before the
// previous clipboard contents are put back.
const RESTORE_WINDOW_MS = 1000;

/**
 * What the clipboard holds right now, in every form Electron can read back.
 * readText() alone is not enough: a screenshot, a file copy or rich text all
 * read as "" there, and writing that "" back would destroy them.
 * The bytes are fetched here, not at restore: an item from clipboard.read()
 * is a live view, and after the transcript is written it reads the transcript.
 * @returns {Promise<Record<string, Blob> | null>} the data by MIME type; null
 *   when nothing is capturable — an empty clipboard, or only formats Electron
 *   cannot read — so the caller skips the restore instead of overwriting the
 *   user's contents. Rejects when the clipboard can't be read: deliver() then
 *   skips the restore (snapshotForRestore), and a selection capture stops
 *   before it writes anything.
 */
async function snapshotClipboard() {
  /** @type {Record<string, Blob>} */
  const snap = {};
  for (const item of await clipboard.read()) {
    for (const format of item.types) {
      const marker = isSecretMarker(format);
      if (format in snap || !(marker || SNAPSHOT_FORMATS.has(format) || isImageFormat(format))) continue;
      // Only a bookmark format yields a ClipboardBookmark; the filter above
      // never lets that one through, so every value here is a Blob.
      const data = /** @type {Blob} */ (await item.getType(format));
      if (data.size > 0 || marker) snap[format] = data;
    }
  }
  // Markers alone are nothing to put back.
  return Object.keys(snap).some((format) => !isSecretMarker(format)) ? snap : null;
}

// deliver()'s snapshot. The async clipboard API can reject (a clipboard
// manager re-owning the clipboard between read() and getType() makes the live
// item reject). The restore is a courtesy, the dictation is not: a failed
// snapshot is logged and means no restore, so the transcript stays on the
// clipboard. All or nothing: putting back part of what was there (the text
// without its image) would quietly lose the rest. Never rejects.
async function snapshotForRestore() {
  try {
    return await snapshotClipboard();
  } catch (err) {
    logger.error("clipboard snapshot failed; the transcript stays on the clipboard:", err);
    return null;
  }
}

/**
 * On Linux, Chromium copies every text clipboard write into the PRIMARY
 * selection too (checked against Electron under Xvfb). Voice commands read
 * PRIMARY as "what the user selected" (#427), so Earheart's own writes (a
 * transcript, a restored clipboard, a capture's marker) must not stay there:
 * clear PRIMARY, but only while it still holds the text just written, so a
 * selection the user made since is kept.
 * @param {string} text
 */
async function forgetOwnPrimary(text) {
  if (process.platform !== "linux" || typeof text !== "string" || text === "") return;
  try {
    // Electron 44+ reaches PRIMARY through clipboard.selection; readText()
    // ignores the old "selection" argument and reads CLIPBOARD instead.
    const primary = clipboard.selection;
    if (primary && (await primary.readText()) === text) primary.clear();
  } catch {
    // Best effort: a voice command re-checks what it reads anyway.
  }
}

/**
 * Put a snapshotClipboard() result back, as one write.
 * @param {Record<string, Blob>} snap
 */
async function restoreSnapshot(snap) {
  const { [URI_LIST_FORMAT]: uris, ...data } = snap;
  const markers = Object.fromEntries(Object.entries(data).filter(([format]) => isSecretMarker(format)));
  // A file copy also lists the paths as plain text, but the references are
  // what a paste into a file manager uses. Anything richer (an image, HTML,
  // RTF) alongside them wins instead.
  const richer = Object.keys(data).some((format) => format !== "text/plain" && !isSecretMarker(format));
  if (uris && !richer) {
    await clipboard.write([new ClipboardItem({ [URI_LIST_FORMAT]: uris, ...markers })]);
    return;
  }
  await clipboard.write([new ClipboardItem(data)]);
  const text = data["text/plain"];
  if (text) await forgetOwnPrimary(typeof text === "string" ? text : await text.text());
}

// Put the snapshot back, but only while the clipboard still holds the
// transcript we wrote: if another app has replaced it since, that copy is the
// user's newer intent and wins. Every restore goes through here so the guard
// cannot drift between the cancel, timer and settle paths.
// The restore is a courtesy to the previous clipboard, never a reason to lose
// the dictation: a failing write is logged and delivery goes on (at the settle
// it would otherwise reject deliver() before this transcript is even written;
// in the timer it would only reach the process-level handler). Never rejects.
/**
 * @param {Record<string, Blob>} snap
 * @param {string} transcript
 */
async function restoreIfUnchanged(snap, transcript) {
  try {
    if (sameText(await clipboard.readText(), transcript)) await restoreSnapshot(snap);
  } catch (err) {
    logger.error("clipboard restore failed:", err);
  }
}

// Line endings are compared loosely, defensively: should a platform hand back
// CRLF for the LF it was given, a multi-line transcript must neither read as
// taken over nor miss its restore.
/** @type {(a: string, b: string) => boolean} */
const sameText = (a, b) => a.replace(/\r\n?/g, "\n") === b.replace(/\r\n?/g, "\n");

// True when another app has put something else on the clipboard since we wrote
// `text`, during the paste delay (another copy, a clipboard manager). Pasting
// then would type THEIR content into the target — an unrelated command or
// private text reaching an agent's input (#291).
//
// Only unambiguous evidence counts, because a false "taken over" silently
// stops auto-paste: readable text that isn't ours, or no text at all while an
// image or a file copy is on offer. An empty read with only text formats is
// a clipboard we couldn't read (Windows answers "" while another app holds it
// open), not proof. On Wayland the check is skipped: an unfocused client —
// the overlay never takes focus — can read a stale selection, so the evidence
// isn't trustworthy there. What remains everywhere is the OS's own race
// between this check and the keystroke landing; it narrows the window, it
// can't close it.
/** @param {string} text */
async function clipboardTakenOver(text) {
  if (process.platform === "linux" && isWayland()) return false;
  try {
    const current = await clipboard.readText();
    if (sameText(current, text)) return false;
    if (current) return true;
    const items = await clipboard.read();
    return items.some((item) => item.types.some((f) => isImageFormat(f) || f === URI_LIST_FORMAT));
  } catch {
    return false;
  }
}

// What the user is told when the paste was held back: the newer copy is
// theirs, and the transcript is a click away instead — in the tray menu, or on
// macOS from the menu bar icon. Read at delivery time, not load time.
function clipboardChanged() {
  return trayOrMenuBar({
    tray: { note: t("deliver.clipboardChanged.note"), hint: t("deliver.clipboardChanged.hint") },
    menuBar: { note: t("deliver.clipboardChanged.noteMac"), hint: t("deliver.clipboardChanged.hintMac") },
  });
}

// The restore armed by the last paste: `{ timer, text, snap }`, where `text` is
// the transcript it put on the clipboard and `snap` what it promised to put
// back. One at a time: a new dictation settles the previous one first.
/** @type {{ timer: NodeJS.Timeout, text: string, snap: Record<string, Blob> } | null} */
let pendingRestore = null;
// A restore the timer has started and not finished: the clipboard calls are
// async, so a new delivery waits for it rather than snapshot and write under it.
let restoring = Promise.resolve();

/**
 * Keep the promise of the last paste's restore now instead of in up to a
 * second: put the user's clipboard back if the transcript is still on it, and
 * wait for a restore already under way. Anything that snapshots the clipboard
 * runs this first (a new dictation, a voice command's selection capture), or
 * it would snapshot the transcript, and the restore, finding the clipboard
 * changed under it, would stand down. The trade: a target app still reading
 * that paste gets the restored contents instead. There is no signal for when
 * a paste has been consumed, and the keystroke has long been sent. Never
 * rejects.
 */
// Called, synchronously, before deliver() writes the clipboard.
/** @type {Set<() => void>} */
const clipboardWriteHooks = new Set();

/**
 * Run `hook` before every deliver() clipboard write (commands/index.js ends
 * the selection capture's late-copy watch with it). → a function that removes it.
 * @param {() => void} hook
 */
function beforeClipboardWrite(hook) {
  clipboardWriteHooks.add(hook);
  return () => clipboardWriteHooks.delete(hook);
}

/** True while a paste's restore is armed: quit settles it first (main.js). */
function restorePending() {
  return pendingRestore !== null;
}

async function settlePendingRestore() {
  if (pendingRestore) {
    const { timer, text, snap } = pendingRestore;
    clearTimeout(timer);
    pendingRestore = null;
    await restoreIfUnchanged(snap, text);
  }
  await restoring;
}

// What has the keyboard, for the chord and for whether the paste can be
// trusted: { kind: "terminal" | "terminal-host" | "other" | "unknown" }.
// Linux only, where both depend on it; elsewhere "other". Never rejects:
// Cancel reads as "unknown" and is caught by the abort check that follows.
/**
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<{ kind: string }>}
 */
async function pasteTarget(signal) {
  if (process.platform !== "linux") return { kind: "other" };
  if (isWayland() || !commandExists("xdotool")) return { kind: "unknown" };
  try {
    const names = await x11Identity(
      { exec: execFileAsync, hasCommand: commandExists, readFile: fs.readFileSync },
      signal
    );
    if (names.length === 0) return { kind: "unknown" };
    return { kind: terminalKind(names) ?? "other" };
  } catch {
    return { kind: "unknown" };
  }
}

// Whether a paste the tool reported sent may still have gone nowhere, so the
// transcript must stay on the clipboard.
/** @param {{ kind: string }} target */
const pasteUncertain = (target) => target.kind !== "other";

const SECURE_INPUT_TIMEOUT_MS = 1500;

// macOS Secure Input; false elsewhere or when the check fails. Never rejects.
/** @param {AbortSignal | undefined} signal */
async function secureInputOn(signal) {
  // Untrusted, no keystroke is sent anyway, and nothing is run to ask.
  if (process.platform !== "darwin" || !accessibilityTrusted()) return false;
  try {
    // A short deadline: this runs on every macOS paste.
    return await macSecureInputActive(execFileAsync, signal, { timeout: SECURE_INPUT_TIMEOUT_MS });
  } catch {
    return false;
  }
}

/**
 * Deliver text to the user.
 * @param {string} text
 * @param {{ mode?: "paste" | "paste-copy" | "clipboard", restoreClipboard?: boolean,
 *   pasteDelayMs?: number }} cfg - settings.output slice
 * @param {AbortSignal} [signal]
 * @param {{targetApp?: string|null}} [opts] - macOS: bundle id of the app
 *   that was frontmost when the take started, passed only when the overlay
 *   was pressed. If Earheart is in front at paste time, the front is handed
 *   back to it before the keystroke.
 * @returns {Promise<{method: "paste"|"paste-copy"|"clipboard"|"clipboard-changed"|"cancelled", note?: string, hint?: string,
 *   info?: string}>}
 *   "clipboard-changed": another app took the clipboard over before the paste,
 *   so nothing was pasted and the transcript is NOT on the clipboard.
 *   `note` is a one-line reason auto-paste fell back to the clipboard (short
 *   enough for the overlay); `hint` is the full instruction for a notification.
 *   `info` is a one-line aside on a paste that went out (macOS Secure Input).
 */
async function deliver(text, cfg, signal, { targetApp = null } = {}) {
  if (signal?.aborted) return { method: "cancelled" };
  // Whoever watches the clipboard for another app's late write (a voice
  // command's selection capture) must not take this one for it.
  for (const hook of clipboardWriteHooks) hook();
  // A restore scheduled by a previous dictation must not fire under this one,
  // but its promise still stands: put the user's contents back now, before
  // this dictation takes its own snapshot — otherwise re-dictating within the
  // second loses them.
  await settlePendingRestore();
  const pasting = cfg.mode === "paste" || cfg.mode === "paste-copy";
  // Only plain "paste" mode restores; "paste-copy" exists precisely to keep
  // the transcript on the clipboard after pasting. `null` means no restore —
  // disabled, or nothing on the clipboard worth putting back.
  const previous = cfg.mode === "paste" && cfg.restoreClipboard ? await snapshotForRestore() : null;
  await clipboard.writeText(text);
  await forgetOwnPrimary(text);

  if (!pasting) {
    return { method: "clipboard" };
  }

  // Give the target app a moment to be focused (the overlay never takes
  // focus, but the clipboard write itself can need a beat on some systems).
  // The focused window and Secure Input are asked meanwhile, so the probes
  // cost the paste no time beyond the delay they share.
  const checks = Promise.all([pasteTarget(signal), secureInputOn(signal)]);
  await sleep(cfg.pasteDelayMs ?? 150);
  const [target, secure] = await checks;
  if (signal?.aborted) {
    // Plain paste promises to put the previous clipboard back. Cancellation
    // before the keystroke should keep that promise too, but only if another
    // app has not replaced our transcript in the meantime.
    if (previous !== null) await restoreIfUnchanged(previous, text);
    return { method: "cancelled" };
  }
  // Ask macOS directly before driving System Events. An untrusted app's
  // keystroke can never land, and the osascript attempt can hang on a
  // permission prompt or fail with an error that doesn't say the grant went
  // stale after an update.
  if (!accessibilityTrusted()) {
    logger.error("auto-paste skipped:", ACCESSIBILITY_OFF.hint);
    // Once per launch, clear a stale grant this build hasn't repaired yet and
    // raise the prompt skipped along with the keystroke. Not awaited: the
    // fallback must not wait on tccutil.
    repairPastePermissionsOnce();
    // A newer copy can arrive during the delay even when paste permission is
    // off. Report it so the pipeline keeps the transcript available to copy.
    if (await clipboardTakenOver(text)) return { method: "clipboard-changed", ...clipboardChanged() };
    return { method: "clipboard", ...ACCESSIBILITY_OFF };
  }
  // Last moment before the keystroke: is what we'd paste still ours? If not,
  // paste nothing and leave the newer copy alone — no restore either, the
  // clipboard is no longer ours to put back.
  if (await clipboardTakenOver(text)) {
    logger.warn("auto-paste skipped: the clipboard changed during the paste delay");
    return { method: "clipboard-changed", ...clipboardChanged() };
  }
  // Cancel during the checks above: no keystroke, and plain paste keeps its
  // promise to put the previous clipboard back, as during the delay.
  if (signal?.aborted) {
    if (previous !== null) await restoreIfUnchanged(previous, text);
    return { method: "cancelled" };
  }
  let outcome;
  try {
    outcome = await simulatePaste(signal, targetApp, target);
  } catch (err) {
    if (signal?.aborted || /** @type {PasteError} */ (err).aborted) return { method: "cancelled" };
    // Text is already on the clipboard, so the user can paste manually. The
    // overlay note vanishes in seconds; the log line is what survives, so it
    // carries the verbatim tool output, not just our reading of it.
    const { note, hint } = explainPasteError(/** @type {PasteError} */ (err));
    logger.error(
      "auto-paste failed:",
      hint,
      "— tool output:",
      /** @type {PasteError} */ (err).message,
      "—",
      /** @type {PasteError} */ (err).cause ?? err
    );
    return { method: "clipboard", note, hint };
  }
  // Cancelled while the keystroke was in flight: the paste may have landed,
  // but nothing after it (the clipboard restore) should run for a dead session.
  if (signal?.aborted) return { method: "cancelled" };
  if (outcome === "restored") {
    // No app name: the log never says where a dictation went.
    logger.info("auto-paste: Earheart was in front after an overlay press; handed focus back to the target app");
  }
  if (outcome === "lost") {
    // Earheart stayed in front, so no keystroke was sent. The transcript stays
    // on the clipboard (no restore) so the user can paste it themselves.
    logger.warn(
      "auto-paste skipped: Earheart was in front after an overlay press and the target app could not be brought back"
    );
    return { method: "clipboard", ...MAC_PASTE_FAILED };
  }

  if (secure) {
    // Sent, but Secure Input may have swallowed it: keep the transcript.
    logger.warn("auto-paste: Secure Input is on; kept the transcript on the clipboard");
    return { method: "paste-copy", info: SECURE_INPUT_INFO };
  }
  if (previous !== null && pasteUncertain(target)) {
    // The keystroke went out, but a terminal (or a window that may be one, or
    // one that couldn't be identified) may have ignored it: leave the
    // transcript where the user can still paste it, and say so.
    logger.info(`auto-paste: kept the transcript on the clipboard (focused window: ${target.kind})`);
    return { method: "paste-copy" };
  }
  if (previous !== null) {
    // Wait for the target app to consume the clipboard before restoring it,
    // and only restore if nothing else has written to it since.
    const timer = setTimeout(() => {
      pendingRestore = null;
      restoring = restoreIfUnchanged(previous, text);
    }, RESTORE_WINDOW_MS);
    pendingRestore = { timer, text, snap: previous };
  }
  // Past the `!pasting` return, so mode is one of the paste modes.
  return { method: /** @type {"paste" | "paste-copy"} */ (cfg.mode) };
}

module.exports = {
  deliver,
  // For the macOS compile check in test/deliver.test.js.
  PASTE_SCRIPT,
  // For voice commands (main/commands/): the same clipboard snapshot/restore
  // and platform checks delivery uses, so a selection capture can leave the
  // user's clipboard exactly as it found it.
  snapshotClipboard,
  restoreSnapshot,
  settlePendingRestore,
  beforeClipboardWrite,
  restorePending,
  forgetOwnPrimary,
  commandExists,
  isWayland,
  accessibilityTrusted,
  automationStatus,
  resetMacPermission,
  fixPastePermissions,
  checkPastePermissions,
  repairPastePermissions,
  shouldRepairAtStartup,
  explainMacPasteError,
  MAC_BUNDLE_ID,
};
