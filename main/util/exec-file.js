// Run a platform tool, preserving timeout and abort information on failure.
// windowsHide keeps PowerShell and other console tools from flashing a window
// (and taking focus before a SendKeys paste) on Windows; no-op elsewhere.
const { execFile } = require("node:child_process");

/**
 * @param {string} cmd
 * @param {readonly string[]} args
 * @param {import("node:child_process").ExecFileOptionsWithStringEncoding} [options]
 * @returns {Promise<string>}
 */
function execFileAsync(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 10000, windowsHide: true, ...options }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      // Prefer the tool's own stderr, but keep the raw error underneath so a
      // caller can tell a timeout or abort apart from a real failure.
      /** @type {Error & {killed?: boolean, aborted?: boolean}} */
      const wrapped = new Error(stderr?.trim() || err.message, { cause: err });
      wrapped.killed = !!err.killed;
      wrapped.aborted = err.name === "AbortError" || err.code === "ABORT_ERR";
      reject(wrapped);
    });
  });
}

module.exports = { execFileAsync };
