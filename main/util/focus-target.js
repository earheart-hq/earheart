// What has the keyboard in another app, as far as a keystroke Earheart sends
// needs to know: is it a terminal (where Ctrl+C is SIGINT and Ctrl+V is not
// paste), and on macOS, has some app turned Secure Input on (which silently
// drops every synthetic keystroke). Shared by voice commands' copy
// (main/commands/platform.js) and dictation's paste (main/output/deliver.js).
//
// Every probe is an exec of a platform tool, injected by the caller so it is
// testable without an OS.

const { OSASCRIPT } = require("./system-tools");

// Terminal emulators. Matched, lowercased and without ".exe", against the X11
// WM_CLASS, the window's process name (/proc comm is cut to 15 characters,
// hence "gnome-terminal-") or the Windows process name.
const TERMINAL_EMULATORS = new Set([
  // Linux
  "gnome-terminal",
  "gnome-terminal-",
  "gnome-terminal-server",
  "kgx",
  "ptyxis",
  "konsole",
  "xterm",
  "uxterm",
  "urxvt",
  "rxvt",
  "urxvtd",
  "st",
  "st-256color",
  "kitty",
  "alacritty",
  "foot",
  "footclient",
  "wezterm",
  "wezterm-gui",
  "org.wezfurlong.wezterm",
  "tilix",
  "terminator",
  "xfce4-terminal",
  "lxterminal",
  "qterminal",
  "mate-terminal",
  "terminology",
  "sakura",
  "guake",
  "tilda",
  "yakuake",
  "ghostty",
  "com.mitchellh.ghostty",
  "warp",
  "warp-terminal",
  "dev.warp.warp",
  "hyper",
  "tabby",
  "cool-retro-term",
  "contour",
  "rio",
  "blackbox",
  "deepin-terminal",
  "cosmic-term",
  "x-terminal-emulator",
  "eterm",
  "wave",
  "waveterm",
  "termite",
  // Windows
  "windowsterminal",
  "openconsole",
  "conhost",
  "cmd",
  "powershell",
  "pwsh",
  "wsl",
  "wslhost",
  "bash",
  "mintty",
  "conemu",
  "conemu64",
  "conemuc",
  "conemuc64",
  "cmder",
  "fluentterminal",
]);
// Editors with an integrated terminal, whose pane can't be told apart from
// the editor's own text.
const TERMINAL_HOSTS = new Set([
  "code",
  "code-oss",
  "codium",
  "vscodium",
  "code - insiders",
  "cursor",
  "windsurf",
  "zed",
  "zed-editor",
]);
// JetBrains IDEs: WM_CLASS "jetbrains-idea" on Linux, idea64.exe on Windows.
const TERMINAL_HOST_PREFIXES = [
  "jetbrains-",
  "idea",
  "pycharm",
  "webstorm",
  "goland",
  "clion",
  "phpstorm",
  "rider",
  "rubymine",
  "datagrip",
  "rustrover",
];

const normalize = (raw) =>
  String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/\.exe$/, "");

/**
 * "terminal" when one of the focused window's names is a terminal emulator,
 * "terminal-host" when it is an editor that may be showing a terminal pane,
 * null otherwise. An emulator wins over a host.
 */
function terminalKind(names) {
  const list = names.map(normalize).filter(Boolean);
  if (list.some((name) => TERMINAL_EMULATORS.has(name))) return "terminal";
  if (list.some((name) => TERMINAL_HOSTS.has(name) || TERMINAL_HOST_PREFIXES.some((p) => name.startsWith(p)))) {
    return "terminal-host";
  }
  return null;
}

/** Whether any of the focused window's names is a terminal, or hosts one. */
function isTerminal(names) {
  return terminalKind(names) !== null;
}

/**
 * The X11 focused window's WM_CLASS names and process name; [] if unreadable.
 * Rejects only when `signal` aborts it.
 * @param {{exec: Function, hasCommand: (cmd: string) => boolean, readFile: Function}} deps
 * @param {AbortSignal} [signal]
 */
async function x11Identity({ exec, hasCommand, readFile }, signal) {
  const id = String(await exec("xdotool", ["getactivewindow"], { timeout: 3000, signal })).trim();
  if (!id) return [];
  const names = [];
  const attempt = async (fn) => {
    try {
      await fn();
    } catch (err) {
      if (signal?.aborted || err.aborted) throw err;
    }
  };
  if (hasCommand("xprop")) {
    await attempt(async () => {
      // WM_CLASS(STRING) = "gnome-terminal-server", "Gnome-terminal-server"
      const out = String(await exec("xprop", ["-id", id, "WM_CLASS"], { timeout: 3000, signal }));
      for (const m of out.matchAll(/"([^"]*)"/g)) names.push(m[1]);
    });
  }
  // xdotool before 3.2021 has no getwindowclassname; the pid works everywhere
  // the window sets _NET_WM_PID.
  await attempt(async () => {
    const pid = String(await exec("xdotool", ["getwindowpid", id], { timeout: 3000, signal })).trim();
    if (/^\d+$/.test(pid)) names.push(String(readFile(`/proc/${pid}/comm`, "utf8")).trim());
  });
  return names.filter(Boolean);
}

/**
 * macOS: true when a secure text field (a password prompt, or a terminal's
 * Secure Keyboard Entry) has turned Secure Input on. System Events then drops
 * synthetic keystrokes without an error. False elsewhere, which means "not
 * known", not "safe"; false too when the check itself fails.
 * Rejects only when `signal` aborts it.
 */
async function macSecureInputActive(exec, signal, { timeout = 5000 } = {}) {
  try {
    const out = await exec(
      OSASCRIPT,
      ["-l", "JavaScript", "-e", "ObjC.import('Carbon'); $.IsSecureEventInputEnabled() ? 'secure' : 'open'"],
      { timeout, signal }
    );
    return String(out).trim() === "secure";
  } catch (err) {
    if (signal?.aborted || err.aborted) throw err;
    return false;
  }
}

module.exports = { terminalKind, isTerminal, x11Identity, macSecureInputActive };
