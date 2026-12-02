// A smoke check's own cleanup: close Settings without holding on anything it
// reports pending. Changes apply live, so a close asks nothing; a change
// still waiting on its pause is sent as the page unloads.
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
