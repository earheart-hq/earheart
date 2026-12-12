// Measure the actual display and run the real overlay in a temporary profile.
// Chromium supplies the audio so the preview needs no microphone or model.
const { app, ipcMain, session, screen } = require("electron");
const { isolateProfile, assertIsolated } = require("./demo-profile");
const profile = isolateProfile(app);
app.commandLine.appendSwitch("use-fake-device-for-media-stream");
app.commandLine.appendSwitch("use-fake-ui-for-media-stream");
const windows = require("../main/windows");
const { readCameraAreas } = require("../main/mac-notch");
const { notchLayoutIssues } = require("./demo-notch");
const { installPermissionHandler } = require("../main/window-guard");
const { waitForLoad } = require("./wait-for-load");
windows.init();
ipcMain.handle("i18n:get", () => require("../main/i18n").snapshot());
app.once("before-quit", () => windows.destroyOverlay());

app
  .whenReady()
  .then(async () => {
    assertIsolated(app, profile);
    await require("../main/settings").init();
    installPermissionHandler(session.defaultSession);
    const win = windows.createOverlay();
    const wc = win.webContents;
    await waitForLoad(wc);
    ipcMain.once("record:error", (_, e) => {
      console.error(e.message);
      app.exit(1);
    });
    ipcMain.once("record:cancelled", () => app.quit());
    ipcMain.once("audio:captured", () => app.quit());
    windows.showOverlay();
    setTimeout(() => app.quit(), 12000);
    // Keep the 12-second demo outside the final-minute countdown.
    wc.send("record:start", { sid: 1, deviceId: null, maxSeconds: 300, livePreview: { enabled: false } });
    const lines = [
      "This is a preview using simulated audio.",
      "Try pausing or dragging the controls.",
      "Drag back to the top center to dock again.",
      "The newest lines should stay visible as you speak.",
    ];
    for (let i = 0; i < lines.length; i++) {
      setTimeout(
        () => wc.send("pipeline:partial", { kind: "raw", text: lines.slice(0, i + 1).join(" ") }),
        1200 + i * 2100
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 2500));
    const { bounds, internal } = screen.getPrimaryDisplay();
    const docked = await wc.executeJavaScript('document.documentElement.hasAttribute("data-notch")');
    console.log("Main display", { bounds, internal, docked, overlay: win.getBounds() });
    if (docked) {
      const { width, left, right, top } = await readCameraAreas();
      const notch = { x: bounds.x + left, y: bounds.y, width: width - left - right, height: top };
      const issues = await notchLayoutIssues(win, notch);
      if (issues.length) console.warn("Check the overlay fit", issues);
      else console.log("The overlay clears the camera", notch);
    } else {
      console.log("Floating overlay. For docking, make the built-in notched display the main display.");
    }
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
