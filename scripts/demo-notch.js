// Stage every dock on any CI display. Install before requiring windows.js
// so the real window code receives simulated display changes on every OS.
function installDemoDocks() {
  let report;
  let taskbar;
  let onWindows = false;
  let taskbarHeight = 0;
  const docks = require("../main/overlay-edges");
  const { alongEdge, edgeBounds, isEdgeReserved } = docks;
  // Whatever bars the machine running this has, show the simulated taskbar
  // below the work area, or the bare screen a hidden one leaves.
  const simulated = ({ workArea }) => ({
    workArea,
    bounds: { ...workArea, height: workArea.height + taskbarHeight },
    scaleFactor: 1,
  });
  docks.canDockToEdges = () => onWindows;
  docks.alongEdge = (edge, card, display) => alongEdge(edge, card, simulated(display));
  docks.edgeBounds = (edge, along, height, display) => edgeBounds(edge, along, height, simulated(display));
  docks.isEdgeReserved = (edge, display) => isEdgeReserved(edge, simulated(display));
  require("../main/windows-taskbar").watchTaskbar = ({ screen }, _win, changed) => {
    taskbar = (sample) => {
      const { workArea } = screen.getPrimaryDisplay();
      const x = workArea.x + workArea.width / 2;
      const y = workArea.y + workArea.height;
      const tint = sample == null ? null : require("../main/windows-taskbar").taskbarColor([sample, sample, sample]);
      onWindows = !!tint;
      taskbarHeight = tint ? 48 : 0;
      changed(tint ? { x, y, tint } : null);
      return y;
    };
  };
  require("../main/mac-notch").watchNotch = (screen, changed) => {
    const { bounds } = screen.getPrimaryDisplay();
    report = (enabled, width, height) => {
      const x = bounds.x + Math.round((bounds.width - width) / 2);
      const notch = enabled ? { x, y: bounds.y, width, height } : null;
      changed(notch);
      return notch;
    };
  };
  return {
    setNotch: (enabled, width = 180, height = 32) => report(enabled, width, height),
    setTaskbar: (sample) => taskbar(sample),
    // Windows with an auto-hidden taskbar: every edge of the screen is bare.
    setHiddenTaskbar: (enabled) => {
      taskbar(null);
      onWindows = enabled;
    },
  };
}

// Exercise the same fit check against simulated cutouts in CI and the actual
// camera in preview-notch.js. Compare the rendered elements in screen points.
async function notchLayoutIssues(win, notch) {
  const { x, y } = win.getBounds();
  const boxes = await win.webContents.executeJavaScript(`(() => {
    const active = !["done","empty","error"].includes(document.getElementById("card").dataset.status);
    const wave = document.getElementById("progress").hidden ? "meter" : "progress";
    const required = ["status-dot", "timer", "status-text", "cancel"];
    if (active) required.push("pause", "stop", wave);
    return [...required, "transcript", "detail-text", "take-actions"].map(id => {
      const el = document.getElementById(id);
      const { left, top, right, bottom, width, height } = el.getBoundingClientRect();
      return { id, left, top, right, bottom, required: required.includes(id),
        visible: width > 0 && height > 0 && getComputedStyle(el).visibility !== "hidden",
        clipped: left < 0 || top < 0 || right > innerWidth || bottom > innerHeight + 1 ||
          (id === "status-text" && el.scrollWidth > el.clientWidth) };
    });
  })()`);
  const issues = [];
  for (const box of boxes) {
    const { id, left, right, top, bottom } = box;
    if (!box.visible) {
      if (box.required) issues.push(`${id} is missing`);
      continue;
    }
    if (box.clipped) issues.push(`${id} is clipped`);
    if (id === "status-dot" || id === "timer") {
      const gap = id === "status-dot" ? notch.x - (x + right) : x + left - (notch.x + notch.width);
      if (gap < 8 || y + top < notch.y || y + bottom > notch.y + notch.height)
        issues.push(`${id} does not fit beside the camera`);
    } else if (y + top < notch.y + notch.height) {
      issues.push(`${id} overlaps the camera row`);
    }
  }
  const wave = boxes.find(({ id }) => id === "meter" || id === "progress");
  if (wave) {
    const status = boxes.find(({ id }) => id === "status-text");
    const pause = boxes.find(({ id }) => id === "pause");
    if (wave.left < status.right + 6 || wave.right > pause.left - 6 || wave.right - wave.left < 30)
      issues.push("The waveform or progress bar crowds the status or Pause button");
  }
  return issues;
}

module.exports = { installDemoDocks, notchLayoutIssues };
