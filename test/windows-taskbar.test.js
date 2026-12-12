const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readTaskbar, taskbarColor, matchTaskbar } = require("../main/windows-taskbar");

test("taskbar colour: ignore invalid pixels, decode COLORREF and discard button highlights", () => {
  const values = [0x452919, 0x452a18, 0xffffff, 0x000000, 0x45281a, -1, 0x1000000, null];
  assert.deepEqual(taskbarColor(values), { color: "rgb(25 41 69)", dark: true, muted: true });
  assert.equal(taskbarColor([-1, 0, 0xffffff]), null);
  const solid = (color) => taskbarColor([color, color, color]);
  assert.deepEqual(solid(0xf9ebe2), { color: "rgb(226 235 249)", dark: false, muted: true });
  assert.equal(solid(0x767676).muted, false);
  assert.equal(solid(0x767676).dark, false);
  assert.equal(solid(0x757575).dark, true);
});

test("taskbar geometry: a covered taskbar still docks, another app's inset does not", () => {
  const display = {
    bounds: { x: 0, y: 0, width: 1707, height: 960 },
    workArea: { x: 0, y: 0, width: 1707, height: 912 },
    scaleFactor: 1.5,
  };
  assert.deepEqual(matchTaskbar(display, [0, 1368, 2560, 1440]), { x: 853.5, y: 912, tint: null });
  assert.equal(matchTaskbar(display, [0, 1392, 2560, 1440]), null);
  assert.equal(matchTaskbar(display, [0, 1368, 2560, 1490]), null);
  assert.equal(matchTaskbar(display, [0, 1368, 2560]), null);
});

// Compile and run the actual PowerShell 5.1 bridge on Windows CI. A runner
// without an interactive Explorer session legitimately has no taskbar.
test("Windows returns a taskbar rectangle and at most seven samples, or no bar", {
  skip: process.platform !== "win32",
}, async () => {
  const data = await readTaskbar();
  assert.ok(Array.isArray(data));
  assert.ok(data.length === 0 || (data.length >= 4 && data.length <= 11));
  assert.ok(data.every(Number.isInteger));
});
