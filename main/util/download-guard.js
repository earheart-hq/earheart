// Guards shared by the long downloads (models: engines/model-manager.js; app
// updates: updates.js), #427 audit 05 L2/L3:
//
//   - an idle watchdog: a transfer that receives no bytes for DOWNLOAD_IDLE_MS
//     fails as stalled. Without it a half-open connection holds "Downloading
//     43%" until undici's own minutes-long body timeout.
//   - a free-space preflight against the bytes still to fetch, so a multi-GB
//     model on a near-full disk is refused up front with both sizes.
//   - the disk-full error the user sees in place of a raw
//     "ENOSPC: no space left on device, write".
//   - coded model download failures (unreachable, HTTP status, checksum),
//     which error-text.js words by their code.
//
// Messages are formatted in the UI language when thrown and also carry
// `i18n: { key, params }`, so error-text.js's describeError renders them too.

const fsp = require("node:fs/promises");
const { t, getLocale } = require("../i18n");

const DOWNLOAD_IDLE_MS = 30_000;
// Head room left after a download: the OS, the app's own logs and settings,
// and the filesystem's reserve all need some.
const FREE_SPACE_MARGIN_BYTES = 256 * 1024 * 1024;

/**
 * @param {string} key
 * @param {Record<string, unknown>} params
 * @param {string} code
 */
function localized(key, params, code) {
  return Object.assign(new Error(t(key, params)), { code, i18n: { key, params } });
}

// "7.3 GB" / "512 MB", in the UI language's number format.
/** @param {number} bytes */
function formatBytes(bytes) {
  const gb = bytes / 1e9;
  const [value, unit] = gb >= 1 ? [gb, "GB"] : [bytes / 1e6, "MB"];
  let number;
  try {
    number = new Intl.NumberFormat(getLocale(), { maximumFractionDigits: 1 }).format(value);
  } catch {
    number = String(Math.round(value * 10) / 10);
  }
  return `${number} ${unit}`;
}

/**
 * The error for a transfer that received nothing for `ms`.
 * @param {number} ms
 */
function stalledError(ms) {
  const seconds = Math.max(1, Math.round(ms / 1000));
  return localized("error.downloadStalled", { seconds }, "ESTALLED");
}

/**
 * Abort a transfer that goes quiet. `signal` is the combined signal to hand to
 * fetch and the stream pipeline (the caller's, plus our own timer); `touch()`
 * re-arms the timer and belongs on every chunk; `stop()` disarms it once the
 * transfer is over. `stalled` is true only when our timer fired, never for the
 * caller's own abort — check it, not the error, which net.fetch may report as
 * a bare AbortError.
 *
 * @param {number} ms
 * @param {AbortSignal} [signal]
 */
function idleWatchdog(ms, signal) {
  const controller = new AbortController();
  /** @type {NodeJS.Timeout | null} */
  let timer = null;
  const touch = () => {
    // clearTimeout(null) is a no-op, as for undefined.
    clearTimeout(/** @type {NodeJS.Timeout | undefined} */ (timer));
    timer = setTimeout(() => controller.abort(stalledError(ms)), ms);
  };
  touch();
  return {
    signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    touch,
    stop: () => clearTimeout(/** @type {NodeJS.Timeout | undefined} */ (timer)),
    get stalled() {
      return controller.signal.aborted && !signal?.aborted;
    },
  };
}

/**
 * Refuse to start when `neededBytes` (plus a margin) won't fit under `dir`.
 * Fails open: a filesystem whose free space can't be read is not a reason to
 * block a download, and a late ENOSPC is still reported by asDiskFull.
 *
 * @param {string} dir
 * @param {number} neededBytes
 * @param {{ statfs?: (dir: string) => Promise<{ bavail: number|bigint, bsize: number|bigint }> }} [opts]
 */
async function ensureFreeSpace(dir, neededBytes, { statfs = fsp.statfs } = {}) {
  if (!(neededBytes > 0)) return;
  let available;
  try {
    const st = await statfs(dir);
    available = Number(st.bavail) * Number(st.bsize);
  } catch {
    return;
  }
  const required = neededBytes + FREE_SPACE_MARGIN_BYTES;
  if (!Number.isFinite(available) || available >= required) return;
  // The margin is part of the stated need, so the message never reads as
  // "needs 7.3 GB, 7.4 GB free".
  throw localized("error.diskSpace", { needed: formatBytes(required), available: formatBytes(available) }, "ENOSPC");
}

/**
 * A model download failure named by code: DOWNLOAD_UNREACHABLE (the request
 * never got an answer, or the connection was lost mid-transfer), DOWNLOAD_HTTP (`params.status`, a number),
 * DOWNLOAD_CHECKSUM (wrong size or hash; the bytes were discarded),
 * DOWNLOAD_NO_SIZE (a custom file whose size nobody states), DOWNLOAD_NAME_CLASH
 * (two files with one name) or DOWNLOAD_NOT_PERMITTED (asWriteRefused). The
 * English `message` names the file for the log; a window gets the code's
 * translated text (error-text.js). `cause` keeps a transport error's detail.
 *
 * @param {"DOWNLOAD_UNREACHABLE"|"DOWNLOAD_HTTP"|"DOWNLOAD_CHECKSUM"|"DOWNLOAD_NO_SIZE"|"DOWNLOAD_NAME_CLASH"|"DOWNLOAD_NOT_PERMITTED"} code
 * @param {string} message
 * @param {{ status?: number }} [params]
 * @param {unknown} [cause]
 */
function downloadError(code, message, params = {}, cause = undefined) {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { code, params });
}

/**
 * A raw ENOSPC as the user-facing disk-full error; anything else unchanged.
 * @param {any} err any thrown value
 */
function asDiskFull(err) {
  if (err?.code !== "ENOSPC" || err.i18n) return err;
  return localized("error.diskFull", {}, "ENOSPC");
}

// A models folder the OS won't let Earheart write (permissions, a read-only
// volume): the user can fix that, so it gets its own code (error-text.js
// words it) instead of the generic text. The OS error, which quotes the
// path, stays as the cause for the log.
const WRITE_REFUSED_CODES = new Set(["EACCES", "EPERM", "EROFS"]);

/**
 * A raw write refusal as DOWNLOAD_NOT_PERMITTED; anything else unchanged.
 * @param {any} err any thrown value
 */
function asWriteRefused(err) {
  if (!WRITE_REFUSED_CODES.has(err?.code)) return err;
  return downloadError("DOWNLOAD_NOT_PERMITTED", `Can't write the model files: ${err.message}`, {}, err);
}

module.exports = {
  DOWNLOAD_IDLE_MS,
  FREE_SPACE_MARGIN_BYTES,
  idleWatchdog,
  stalledError,
  ensureFreeSpace,
  downloadError,
  asDiskFull,
  asWriteRefused,
};
