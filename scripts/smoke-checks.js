const { ipcMain } = require("electron");

function createChecks(label) {
  let total = 0;
  let failed = 0;
  function check(name, ok, detail) {
    total++;
    if (!ok) failed++;
    const suffix = detail ? ` (${detail})` : "";
    console.log(`[${label}] ${ok ? "ok  " : "FAIL"} ${name}${suffix}`);
  }
  function summarize() {
    console.log(`[${label}] ${total - failed}/${total} checks passed`);
    return failed ? 1 : 0;
  }
  function assertAll() {
    if (failed) throw new Error(`${failed} check(s) failed`);
    console.log(`[${label}] all ${total} checks passed`);
  }
  return { check, summarize, assertAll };
}

function waitForMessage(channel, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ipcMain.removeListener(channel, handler);
      reject(new Error(`timed out waiting for ${channel}`));
    }, timeoutMs);
    const handler = (_event, payload) => {
      clearTimeout(timer);
      resolve(payload);
    };
    ipcMain.once(channel, handler);
  });
}

module.exports = { createChecks, waitForMessage };
