// Start-on-login (autostart) across Windows, macOS and Linux.
//
// Windows and macOS expose a native login-items API through Electron's
// app.setLoginItemSettings / app.getLoginItemSettings, so we let the OS track
// the registration. Linux has no such API; instead the freedesktop XDG
// autostart spec says any .desktop file in ~/.config/autostart is launched by
// the desktop environment at login, so on Linux we write (or remove) that file
// ourselves.
//
// Logging in should land you in the tray with the hotkey ready, not in a
// settings window. Windows and Linux launch the app with --hidden for that;
// macOS ignores the login item's arguments, so there wasOpenedAtLogin() asks
// Electron whether this launch came from the login item instead.

const { app } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

// The app's desktop id (package.json desktopName, the entry the Linux
// packages install). Releases before it was a reverse-DNS id wrote the
// autostart entry as earheart.desktop; migrateLinuxEntry() moves that one.
const LINUX_DESKTOP_FILE = "dev.cleanunicorn.earheart.desktop";
const LEGACY_LINUX_DESKTOP_FILE = "earheart.desktop";

// Arguments the login item launches with, so login lands in the tray (not a
// window). Shared by the set and get calls below: on Windows
// getLoginItemSettings compares the stored launch command against the args you
// query with, so the two MUST match or the read-back state drifts.
const LOGIN_ITEM_ARGS = ["--hidden"];

// Exec= is not a shell command: the Desktop Entry spec tokenizes it itself,
// and paths containing spaces must be quoted. Two escaping layers apply, in
// order. First the Exec quoting rules: percent signs are field-code markers
// even inside quotes, and backslash, quote, dollar and backtick need a
// backslash inside a quoted argument. Then the key-file string rules, which
// run before Exec parsing when the file is read: every backslash in the value
// must itself be doubled, or GLib rejects the entry and nothing launches.
/** @param {string} value */
function desktopExecArg(value) {
  const quoted = String(value)
    .replace(/%/g, "%%")
    .replace(/([\\"`$])/g, "\\$1");
  return `"${quoted.replace(/\\/g, "\\\\")}"`;
}

// The command the desktop environment should run at login. On Linux AppImages
// the relaunchable path lives in $APPIMAGE — process.execPath points inside the
// mounted image and would be stale next boot — so prefer it; fall back to
// execPath for .deb installs and `npm start` development runs.
function linuxLaunchCommand() {
  const exec = process.env.APPIMAGE || process.execPath;
  return `${desktopExecArg(exec)} --hidden`;
}

// A minimal but complete XDG autostart entry. X-GNOME-Autostart-enabled keeps
// GNOME from treating the entry as disabled.
function linuxDesktopEntry(command = linuxLaunchCommand()) {
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Name=Earheart",
    "Comment=Private, hotkey-driven voice dictation",
    `Exec=${command}`,
    "Icon=earheart",
    "Terminal=false",
    "X-GNOME-Autostart-enabled=true",
    "",
  ].join("\n");
}

function linuxAutostartPath(name = LINUX_DESKTOP_FILE) {
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(configHome, "autostart", name);
}

const legacyAutostartPath = () => linuxAutostartPath(LEGACY_LINUX_DESKTOP_FILE);

/** @param {string} file */
function unlinkIfPresent(file) {
  try {
    fs.unlinkSync(file);
  } catch (err) {
    // Already absent is success — nothing to remove.
    if (/** @type {NodeJS.ErrnoException} */ (err).code !== "ENOENT") throw err;
  }
}

// Move an entry an earlier release wrote under the legacy name to the current
// one, as it is: a user's "off" (Hidden=true, X-GNOME-Autostart-enabled=false)
// is an edit inside it and must survive. Beside an entry under the current
// name the legacy one is only removed, or Earheart would start twice at login
// (and the second, a --hidden relaunch, would open Settings). Idempotent; runs
// before the state is read or written. Never throws: a legacy entry left in
// place still launches, and linuxIsEnabled() still reads it.
// → "none" | "renamed" | "removed" | "failed"
function migrateLinuxEntry({ platform = process.platform } = {}) {
  if (platform !== "linux") return "none";
  const legacy = legacyAutostartPath();
  try {
    if (!fs.existsSync(legacy)) return "none";
    if (fs.existsSync(linuxAutostartPath())) {
      fs.unlinkSync(legacy);
      return "removed";
    }
    fs.renameSync(legacy, linuxAutostartPath());
    return "renamed";
  } catch {
    return "failed";
  }
}

// Whether an XDG autostart entry will actually launch. Desktop tools turn one
// off by editing it rather than deleting it: Hidden=true (the spec's way, also
// what a user-level override of a system entry uses) or, on GNOME,
// X-GNOME-Autostart-enabled=false (GNOME Tweaks).
/** @param {string} text */
function linuxEntryEnabled(text) {
  const keys = new Map();
  let inEntry = false;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      inEntry = line === "[Desktop Entry]";
      continue;
    }
    const eq = line.indexOf("=");
    if (inEntry && eq > 0 && !line.startsWith("#")) keys.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  if (keys.get("Hidden") === "true") return false;
  if (keys.get("X-GNOME-Autostart-enabled") === "false") return false;
  return true;
}

// The entry under the current name, else one a failed migration left under
// the legacy name: either launches at login.
/** @param {(file: string) => string} [read] */
function linuxIsEnabled(read = (file) => fs.readFileSync(file, "utf8")) {
  for (const file of [linuxAutostartPath(), legacyAutostartPath()]) {
    try {
      return linuxEntryEnabled(read(file));
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code !== "ENOENT") throw err;
    }
  }
  return false;
}

/** @param {boolean} enabled */
function applyLinux(enabled) {
  const file = linuxAutostartPath();
  if (enabled) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, linuxDesktopEntry());
  } else {
    unlinkIfPresent(file);
  }
  // One entry, under the current name, whichever way the setting went.
  unlinkIfPresent(legacyAutostartPath());
}

// Set whether Earheart launches at login. Idempotent. Called when the user
// saves Settings; a launch calls reconcile() instead, which never overrides a
// choice made in the OS.
/** @param {boolean} enabled */
function apply(enabled) {
  if (process.platform === "linux") {
    migrateLinuxEntry();
    applyLinux(enabled);
    return;
  }
  // Windows + macOS: native login item. The --hidden argument covers Windows;
  // macOS ignores args, and openAsHidden, which only macOS 12 and earlier
  // honoured, is gone since Electron 44.
  app.setLoginItemSettings({
    openAtLogin: enabled,
    args: LOGIN_ITEM_ARGS,
  });
}

// Decide whether autostart is on from an Electron login-item settings object.
// On Windows, openAtLogin only reads true when the query args match the ones the
// item was registered with — so we always query with LOGIN_ITEM_ARGS — but
// executableWillLaunchAtLogin reflects the run key directly (it ignores args),
// which is the most faithful "will it actually launch?" signal. macOS/Linux
// don't set that field, so fall back to openAtLogin there.
/** @param {Partial<Electron.LoginItemSettings>} item */
function loginItemEnabled(item) {
  return item.executableWillLaunchAtLogin ?? item.openAtLogin ?? false;
}

// Whether this launch came from the macOS login item. macOS starts the app
// without the --hidden argument (setLoginItemSettings' args are Windows-only,
// and Electron 45 removed openAsHidden/wasOpenedAsHidden), so main.js asks
// here as well (getLoginItemSettings().wasOpenedAtLogin, macOS only). Windows
// and Linux pass --hidden instead and are never asked; a failing query reads
// as a visible launch.
function wasOpenedAtLogin({ platform = process.platform, getSettings = () => app.getLoginItemSettings() } = {}) {
  if (platform !== "darwin") return false;
  try {
    return getSettings()?.wasOpenedAtLogin === true;
  } catch {
    return false;
  }
}

// Whether autostart is currently registered with the OS. Used as the source of
// truth so the settings UI reflects reality even if it drifted.
function isEnabled() {
  if (process.platform === "linux") {
    migrateLinuxEntry();
    return linuxIsEnabled();
  }
  return loginItemEnabled(app.getLoginItemSettings({ args: LOGIN_ITEM_ARGS }));
}

// At launch: refresh the login item's launch command (a moved AppImage, an
// updated install path) when the setting is on AND the OS still has the item
// enabled. Nothing else is written. A login item the user turned off in the
// OS (Task Manager's Startup apps, System Settings ▸ Login Items, GNOME Tweaks)
// stays off, and Settings shows it off (settings:get reads isEnabled()); one
// they added there stays on. Only a save in Settings changes the OS state.
// → whether it wrote.
/**
 * @param {boolean} wanted
 * @param {{ enabled?: () => boolean, write?: (enabled: boolean) => void }} [deps]
 */
function reconcile(wanted, { enabled = isEnabled, write = apply } = {}) {
  if (!wanted || !enabled()) return false;
  write(true);
  return true;
}

module.exports = {
  apply,
  isEnabled,
  reconcile,
  linuxEntryEnabled,
  linuxIsEnabled,
  migrateLinuxEntry,
  wasOpenedAtLogin,
  // Exported for unit tests (pure, no Electron).
  loginItemEnabled,
  linuxDesktopEntry,
  linuxLaunchCommand,
  desktopExecArg,
  linuxAutostartPath,
};
