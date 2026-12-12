// The taskbar can have a different theme from apps. Read the visible colour
// at the join, including the accent and wallpaper tint, without capturing an image.
const { execFileAsync } = require("./util/exec-file");
const { powershellArgs, powershellPath } = require("./util/system-tools");

// Run once at startup and on system changes, never in the hotkey path. Use
// physical pixels throughout the native call. WindowFromPoint also protects
// against reading an app covering the bar, e.g. a full-screen presentation.
const MEASURE = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class Taskbar {
  struct Rect { public int left, top, right, bottom; }
  struct Point { public int x, y; }
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr FindWindow(string cls, string name);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Rect rect);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint flags);
  [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr window);
  [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr window, IntPtr dc);
  [DllImport("gdi32.dll")] static extern int GetPixel(IntPtr dc, int x, int y);

  public static int[] Measure() {
    SetThreadDpiAwarenessContext(new IntPtr(-4));
    IntPtr bar = FindWindow("Shell_TrayWnd", null);
    Rect r;
    if (bar == IntPtr.Zero || !GetWindowRect(bar, out r) || r.top <= 0 ||
        r.right - r.left < r.bottom - r.top) return new int[0];
    var result = new List<int> {r.left, r.top, r.right, r.bottom};
    IntPtr dc = GetDC(IntPtr.Zero);
    if (dc == IntPtr.Zero) return result.ToArray();
    try {
      // Just inside the top border, above the icons and their backplates.
      int y = r.top + Math.Max(2, (r.bottom - r.top) / 20);
      for (int i = -3; i <= 3; i++) {
        int x = (r.right + r.left) / 2 + i * (r.right - r.left) / 40;
        IntPtr hit = WindowFromPoint(new Point { x = x, y = y });
        if (hit == bar || GetAncestor(hit, 2) == bar) result.Add(GetPixel(dc, x, y));
      }
    } finally { ReleaseDC(IntPtr.Zero, dc); }
    return result.ToArray();
  }
}
'@
ConvertTo-Json -Compress -InputObject ([Taskbar]::Measure())
`;

/**
 * @param {AbortSignal} [signal]
 * @returns {Promise<number[]>}
 */
async function readTaskbar(signal) {
  const output = await execFileAsync(powershellPath(), powershellArgs(MEASURE), { timeout: 5000, signal });
  return JSON.parse(output);
}

// GDI returns 0x00bbggrr, or -1 on failure. Take the median of each
// channel so a stray highlight on a task button cannot tint the whole bar.
/** @param {number[]} samples */
function taskbarColor(samples) {
  const pixels = samples.filter((c) => Number.isInteger(c) && c >= 0 && c <= 0xffffff);
  if (pixels.length < 3) return null;
  const rgb = [0, 8, 16].map((shift) => {
    const values = pixels.map((c) => (c >> shift) & 255).sort((a, b) => a - b);
    return values[Math.floor(values.length / 2)];
  });
  const [r, g, b] = rgb.map((v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  // Choose whichever of black and white has more contrast. The ordinary
  // coral dots in tokens.css need luminance below 0.055 or above 0.579
  // for 3:1. Round inward and use the stronger palette everywhere else.
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return { color: `rgb(${rgb.join(" ")})`, dark: luminance < 0.179, muted: luminance < 0.05 || luminance > 0.6 };
}

/**
 * @param {Electron.Display} display
 * @param {number[]} measurement Physical bounds followed by GDI colours.
 */
function matchTaskbar({ bounds, workArea, scaleFactor }, measurement) {
  const [left, top, right, bottom, ...pixels] = measurement;
  const y = workArea.y + workArea.height;
  // An inset can be another appbar. Require Explorer's actual rectangle to
  // meet the work area on this display, allowing for rounding at 125/150%.
  if (
    ![left, top, right, bottom].every(Number.isFinite) ||
    Math.abs(left - bounds.x * scaleFactor) > 2 ||
    Math.abs(top - y * scaleFactor) > 2 ||
    Math.abs(right - (bounds.x + bounds.width) * scaleFactor) > 2 ||
    Math.abs(bottom - (bounds.y + bounds.height) * scaleFactor) > 2
  )
    return null;
  return { x: bounds.x + bounds.width / 2, y, tint: taskbarColor(pixels) };
}

/** @typedef {NonNullable<ReturnType<typeof matchTaskbar>>} Taskbar */
/**
 * @param {typeof import("electron")} electron
 * @param {Electron.BrowserWindow} win
 * @param {(taskbar: Taskbar | null) => void} changed
 * @param {typeof readTaskbar} [probe]
 */
function watchTaskbar({ screen, nativeTheme, systemPreferences }, win, changed, probe = readTaskbar) {
  if (process.platform !== "win32") return null;
  const controller = new AbortController();
  let probing = false;
  let revision = 0;
  let measuredGeometry = "";
  /** @param {Electron.Display} display */
  function geometry({ id, bounds, workArea, scaleFactor }) {
    return JSON.stringify([id, bounds, workArea, scaleFactor]);
  }
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  async function refresh() {
    timer = undefined;
    if (probing || controller.signal.aborted) return;
    const request = revision;
    const display = screen.getPrimaryDisplay();
    measuredGeometry = geometry(display);
    const { bounds, workArea } = display;
    // Auto-hide reserves at most a sliver. Keep its reveal target clear.
    if (
      !bounds ||
      bounds.y + bounds.height - (workArea.y + workArea.height) < 20 ||
      nativeTheme.shouldUseHighContrastColors
    ) {
      changed(null);
      return;
    }
    probing = true;
    let bar = null;
    try {
      bar = matchTaskbar(display, await probe(controller.signal));
    } catch {
      // Explorer or PowerShell may be unavailable. Leave the bar floating.
    }
    probing = false;
    if (controller.signal.aborted) return;
    if (request === revision) changed(bar);
    // If the debounce expired during this probe, catch up once with the
    // latest display. A newer timer still pending will do that itself.
    else if (!timer) void refresh();
  }
  // Explorer sends a burst of notifications while it changes colours.
  function schedule() {
    if (controller.signal.aborted) return;
    revision++;
    clearTimeout(timer);
    // The old edge may now be off-screen. Float while Explorer settles,
    // but keep the dock in place for colour-only or secondary changes.
    if (nativeTheme.shouldUseHighContrastColors || geometry(screen.getPrimaryDisplay()) !== measuredGeometry)
      changed(null);
    timer = setTimeout(refresh, 300);
  }
  screen.on("display-added", schedule);
  screen.on("display-removed", schedule);
  screen.on("display-metrics-changed", schedule);
  nativeTheme.on("updated", schedule);
  systemPreferences.on("accent-color-changed", schedule);
  systemPreferences.on("color-changed", schedule);
  // Changing just the wallpaper or the taskbar's accent switch need not
  // change the app theme or the accent colour itself. Electron drops the
  // hook with this window. WM_SETTINGCHANGE uses 0 for theme broadcasts.
  win.hookWindowMessage(0x001a, (param) => {
    const action = param.readUInt32LE();
    if (action === 0 || action === 0x14) schedule(); // SPI_SETDESKWALLPAPER
  });
  void refresh();
  return () => {
    controller.abort();
    clearTimeout(timer);
    screen.removeListener("display-added", schedule);
    screen.removeListener("display-removed", schedule);
    screen.removeListener("display-metrics-changed", schedule);
    nativeTheme.removeListener("updated", schedule);
    systemPreferences.removeListener("accent-color-changed", schedule);
    systemPreferences.removeListener("color-changed", schedule);
  };
}

module.exports = { watchTaskbar, readTaskbar, taskbarColor, matchTaskbar };
