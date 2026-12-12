// Electron exposes the work area, but a menu bar alone doesn't tell us
// whether there's a camera cutout. Ask AppKit for the usable rectangles
// beside it. NSScreen.screens[0] and Electron's primary display share an
// origin, and both describe the display in points.
const { execFileAsync } = require("./util/exec-file");
const { OSASCRIPT } = require("./util/system-tools");

const MEASURE = `
ObjC.import('AppKit');
var screen = $.NSScreen.screens.firstObject;
var left = screen.auxiliaryTopLeftArea.size;
var right = screen.auxiliaryTopRightArea.size;
JSON.stringify({
  width: screen.frame.size.width, height: screen.frame.size.height,
  left: left.width, right: right.width, top: Math.max(left.height, right.height)
});
`;

async function readCameraAreas() {
  const result = await execFileAsync(OSASCRIPT, ["-l", "JavaScript", "-e", MEASURE], { timeout: 2000 });
  return JSON.parse(result);
}

/**
 * @param {Electron.Display} display
 * @param {typeof readCameraAreas} probe
 * @returns {Promise<Electron.Rectangle | null | undefined>} A cutout, null
 * for a display without one, or undefined if the measurement failed.
 */
async function measureNotch(display, probe) {
  if (!display.internal || display.rotation !== 0) return null;
  const { bounds } = display;
  try {
    const { width, height, left, right, top } = await probe();
    // Reject a stale resolution, empty auxiliary rectangles, or a gap
    // without enough space on both sides for our indicators.
    if (width !== bounds.width || height !== bounds.height || ![left, right, top].every(Number.isFinite))
      return undefined;
    const gap = width - left - right;
    if (top <= 0 || top >= height / 2 || gap <= 0 || Math.min(left, right) < 180) return null;
    return { x: bounds.x + Math.floor(left), y: bounds.y, width: Math.ceil(gap), height: Math.ceil(top) };
  } catch {
    // A failed probe must never prevent a recording.
    return undefined;
  }
}

// Probe while the microphone window loads, never on the hotkey path. A
// display change can supersede an in-flight probe (including lid close).
/**
 * @param {Electron.Screen} screen
 * @param {(notch: Electron.Rectangle | null) => void} changed
 * @param {typeof readCameraAreas} [probe]
 */
function watchNotch(screen, changed, probe = readCameraAreas) {
  if (process.platform !== "darwin") return null;
  let current = "";
  let revision = 0;
  function refresh() {
    const display = screen.getPrimaryDisplay();
    const key = JSON.stringify([display.id, display.internal, display.bounds, display.rotation]);
    if (key === current) return;
    current = key;
    const request = ++revision;
    measureNotch(display, probe).then((notch) => {
      if (request !== revision) return;
      // On a timeout or stale resolution, let the next display event retry
      // even if the primary screen still has the same ID and bounds.
      if (notch === undefined) current = "";
      changed(notch ?? null);
    });
  }
  screen.on("display-added", refresh);
  screen.on("display-removed", refresh);
  screen.on("display-metrics-changed", refresh);
  refresh();
  return () => {
    revision++;
    screen.removeListener("display-added", refresh);
    screen.removeListener("display-removed", refresh);
    screen.removeListener("display-metrics-changed", refresh);
  };
}

module.exports = { readCameraAreas, watchNotch };
