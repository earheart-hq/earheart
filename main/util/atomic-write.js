// Replace a small file in userData so that a crash or a power cut leaves
// either the previous contents or the new ones, never a truncated mix.
//
// The data goes to a temp file beside the destination, owner-only (0600),
// which is flushed to disk and then renamed over the destination; the
// directory is flushed too, so the rename itself survives a power cut. Without
// the flushes, a filesystem that reorders metadata (ext4 data=writeback, APFS)
// can come back with a zero-length file after the rename. Settings, History,
// usage, the RTF estimate, retained audio and the ducking marker all write
// through here.
//
// On Windows the rename fails with EPERM, EBUSY or EACCES while another
// process (an antivirus scan, the search indexer, a sync client, an editor)
// holds the destination open; that usually passes in a moment, so the rename
// alone is retried there with a short bounded backoff (util/retry-sync.js).
//
// `durable: false` is for a file that only matters while the app runs (the
// Stream Deck status file, main/status-file.js): still replaced by a rename,
// so a reader never sees half of it, but nothing is forced to disk and a
// refused rename on Windows is not retried (the main thread doesn't wait; the
// caller writes again on its next change or poll).
//
// `fs` is looked up per call (and can be injected), so a caller's own fs —
// or a test that stubs one function — is used for every step.

const nodeFs = require("node:fs");
const path = require("node:path");
const { retrySync, sleepSync } = require("./retry-sync");

const WINDOWS_RENAME_REFUSALS = new Set(["EPERM", "EBUSY", "EACCES"]);

/**
 * @param {string} file
 * @param {string | Buffer} data
 * @param {{ fs?: typeof import("node:fs"), mode?: number, platform?: string, sleep?: (ms: number) => void, durable?: boolean }} [opts]
 */
function writeFileAtomic(
  file,
  data,
  { fs = nodeFs, mode = 0o600, platform = process.platform, sleep = sleepSync, durable = true } = {}
) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    // A temp file left by a crashed process with this pid would keep its old
    // mode: `mode` applies only when a file is created.
    fs.rmSync(tmp, { force: true });
    fs.writeFileSync(tmp, data, { mode });
    if (durable) flush(fs, tmp, "r+");
    const rename = () => fs.renameSync(tmp, file);
    if (platform === "win32" && durable) retrySync(rename, { codes: WINDOWS_RENAME_REFUSALS, sleep });
    else rename();
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Never created, or already gone.
    }
    throw err;
  }
  // Best effort: Windows can't open a directory to flush it (NTFS journals
  // the rename itself), and the new file is already in place either way.
  if (durable && platform !== "win32") {
    try {
      flush(fs, path.dirname(file), "r");
    } catch {
      // The data is written; only the rename's durability is unconfirmed.
    }
  }
}

/**
 * @param {typeof import("node:fs")} fs
 * @param {string} target
 * @param {string} flags
 */
function flush(fs, target, flags) {
  const fd = fs.openSync(target, flags);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * @param {string} file
 * @param {(from: string, to: string) => void} keep fs.renameSync or fs.copyFileSync
 * @param {string} label
 * @param {Pick<typeof import("./logger"), "warn">} logger
 */
function preserveCorruptFile(file, keep, label, logger) {
  let backup = `${file}.corrupt-${Date.now()}-${process.pid}`;
  let suffix = 0;
  while (nodeFs.existsSync(backup)) {
    backup = `${file}.corrupt-${Date.now()}-${process.pid}-${++suffix}`;
  }
  try {
    keep(file, backup);
    logger.warn(`corrupt ${label} preserved at`, backup);
    return true;
  } catch (err) {
    logger.warn(`corrupt ${label} backup failed:`, /** @type {Error} */ (err).message);
    return false;
  }
}

module.exports = { writeFileAtomic, preserveCorruptFile };
