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
// hence "gnome-terminal-" and "io.elementary.t") or the Windows process name.
// A deny-list: what it doesn't name is not known to be a terminal, which is
// why the copy guard (isTerminal) adds window classes and word patterns.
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
  "io.elementary.terminal",
  "io.elementary.t",
  "roxterm",
  "mlterm",
  "kterm",
  "lxterm",
  "aterm",
  "xvt",
  "zutty",
  "tym",
  "pterm",
  "putty",
  "org.gnome.console",
  "gnome-console",
  "org.gnome.ptyxis",
  "termius",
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
  // Neovim GUIs, whose :terminal is a terminal.
  "neovide",
  "nvim-qt",
  "goneovim",
  "fvim",
]);
// Windows window classes (GetClassName) of console and terminal windows. A
// conhost console's window reports the program it launched as its process
// (ubuntu, python, node, ssh…), so on Windows the class is the signal that
// holds: ConsoleWindowClass (conhost), CASCADIA_HOSTING_WINDOW_CLASS
// (Windows Terminal), PseudoConsoleWindow (ConPTY), mintty (Git Bash,
// Cygwin, MSYS2), VirtualConsoleClass (ConEmu, Cmder), PuTTY and KiTTY.
const WINDOWS_TERMINAL_CLASSES = [
  "ConsoleWindowClass",
  "CASCADIA_HOSTING_WINDOW_CLASS",
  "PseudoConsoleWindow",
  "mintty",
  "VirtualConsoleClass",
  "PuTTY",
  "KiTTY",
];
const WINDOWS_TERMINAL_CLASS_SET = new Set(WINDOWS_TERMINAL_CLASSES.map((c) => c.toLowerCase()));
// For the copy guard only (dictation's paste uses the lists above): a name
// with a word that starts with "term" or "console", or ends with "term",
// "terminal", "console" or "tty", is taken for a terminal too. That catches
// terminals no list names (xfce's, distro forks, new ones) at the cost of
// the odd non-terminal declining a copy keystroke, which is the safe side.
// Words, not substrings: "Mattermost" is not a terminal.
const terminalWord = (/** @type {string} */ word) =>
  /^(term|console)/.test(word) || /(term|terminal|console|tty)$/.test(word);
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

const normalize = (/** @type {string} */ raw) =>
  String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/\.exe$/, "");

/**
 * "terminal" when one of the focused window's names is a terminal emulator,
 * "terminal-host" when it is an editor that may be showing a terminal pane,
 * null otherwise. An emulator wins over a host.
 * @param {string[]} names
 * @returns {"terminal" | "terminal-host" | null}
 */
function terminalKind(names) {
  const list = names.map(normalize).filter(Boolean);
  if (list.some((name) => TERMINAL_EMULATORS.has(name))) return "terminal";
  if (list.some((name) => TERMINAL_HOSTS.has(name) || TERMINAL_HOST_PREFIXES.some((p) => name.startsWith(p)))) {
    return "terminal-host";
  }
  return null;
}

/**
 * The copy guard (voice commands' Ctrl+C): whether any of the focused
 * window's names (WM_CLASS, process name, Windows window class) is, hosts, or
 * looks like a terminal. Still a deny-list: a terminal that matches none of
 * the names, classes or word patterns above is not caught. Callers refuse the
 * keystroke when the window has no readable names at all.
 * @param {string[]} names
 * @returns {boolean}
 */
function isTerminal(names) {
  if (terminalKind(names) !== null) return true;
  const list = names.map(normalize).filter(Boolean);
  return list.some(
    (name) => WINDOWS_TERMINAL_CLASS_SET.has(name) || name.split(/[^a-z0-9]+/).some((word) => terminalWord(word))
  );
}

/**
 * The X11 focused window's WM_CLASS names and process name; [] if unreadable.
 * Rejects only when `signal` aborts it.
 * @param {{exec: Function, hasCommand: (cmd: string) => boolean, readFile: Function}} deps
 * @param {AbortSignal} [signal]
 */
async function x11Identity(deps, signal) {
  return (await x11Window(deps, signal)).names;
}

/**
 * The X11 focused window's id ("" if none) and its names as x11Identity
 * reads them, so a caller can check later that the same window still has
 * the keyboard. Rejects when `signal` aborts it or the active window can't
 * be read at all.
 * @param {{exec: Function, hasCommand: (cmd: string) => boolean, readFile: Function}} deps
 * @param {AbortSignal} [signal]
 * @returns {Promise<{id: string, names: string[]}>}
 */
async function x11Window({ exec, hasCommand, readFile }, signal) {
  const id = String(await exec("xdotool", ["getactivewindow"], { timeout: 3000, signal })).trim();
  if (!id) return { id: "", names: [] };
  /** @type {string[]} */
  const names = [];
  const attempt = async (/** @type {() => Promise<void>} */ fn) => {
    try {
      await fn();
    } catch (err) {
      if (signal?.aborted || /** @type {Error & { aborted?: boolean }} */ (err).aborted) throw err;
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
  return { id, names: names.filter(Boolean) };
}

/**
 * macOS: true when a secure text field (a password prompt, or a terminal's
 * Secure Keyboard Entry) has turned Secure Input on. System Events then drops
 * synthetic keystrokes without an error. False elsewhere, which means "not
 * known", not "safe"; false too when the check itself fails.
 * Rejects only when `signal` aborts it.
 * @param {(cmd: string, args: string[], opts: { timeout: number, signal?: AbortSignal }) => Promise<unknown>} exec
 * @param {AbortSignal} [signal]
 * @param {{ timeout?: number }} [opts]
 * @returns {Promise<boolean>}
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
    if (signal?.aborted || /** @type {Error & { aborted?: boolean }} */ (err).aborted) throw err;
    return false;
  }
}

module.exports = {
  terminalKind,
  isTerminal,
  x11Identity,
  x11Window,
  macSecureInputActive,
  WINDOWS_TERMINAL_CLASSES,
};
