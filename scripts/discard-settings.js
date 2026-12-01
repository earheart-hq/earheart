// A smoke check's own cleanup: close Settings, dropping any edits the check
// left unsaved. A close with unsaved edits asks first (epic #427 M2); the
// checks of that question drive it themselves in settings-smoke.js.
const { BrowserWindow } = require("electron");
const windows = require("../main/windows");

function discardAndCloseSettings() {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed() && win.webContents.getURL().includes("settings.html")) {
      windows.setSettingsDirty(win.webContents, false);
    }
  }
  windows.closeSettings();
}

module.exports = { discardAndCloseSettings };
