// Stage both layouts on any CI display. Install before requiring windows.js
// so the real window code receives a display change in place of AppKit.
function installDemoNotch() {
  let report;
  require("../main/mac-notch").watchNotch = (screen, changed) => {
    const { bounds } = screen.getPrimaryDisplay();
    report = (enabled) => {
      const x = bounds.x + Math.round((bounds.width - 180) / 2);
      changed(enabled ? { x, y: bounds.y, width: 180, height: 32 } : null);
    };
  };
  return (enabled) => report(enabled);
}

module.exports = { installDemoNotch };
