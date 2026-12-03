// Retained dictation audio (#343) as the app uses it: the one audio store
// under userData, when a dictation's recording is kept, the limits that prune
// it, export to a file the user picks, and retranscription of a kept
// recording. The storage format, encryption and failure rules live in
// main/audio-store.js; this file is the policy around them.
//
// A recording is kept only when all of these hold: the user turned on
// Settings → History → Keep recordings (`recordings.keep`, off by default),
// History is on (a recording is kept as its History entry's audio, by the
// entry id from main/history.js), and the OS offers real secure storage (the
// store refuses otherwise). With retention off nothing here writes to disk.

const electron = require("electron");
const fs = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");
const { createAudioStore } = require("./audio-store");
const history = require("./history");
const logger = require("./util/logger");
const { cancelledError } = require("./util/cancelled");

/** @type {ReturnType<typeof createAudioStore> | null} */
let store = null;

// Electron's members are read only when the store is first used, so the
// pure parts (createRetranscriber, exportWav) load under plain `node --test`.
function getStore() {
  if (store) return store;
  const { app } = electron;
  store = createAudioStore({
    dir: () => path.join(app.getPath("userData"), "audio"),
    // safeStorage answers only after `ready`; before it, nothing is secure.
    safeStorage: () => (typeof app?.isReady === "function" && app.isReady() ? (electron.safeStorage ?? null) : null),
    log: logger,
  });
  return store;
}

/**
 * @param {IpcSettings} cfg
 * @returns {import("./audio-store").Limits}
 */
function limitsOf(cfg) {
  return { maxAgeDays: cfg.recordings.maxAgeDays, maxMegabytes: cfg.recordings.maxMegabytes };
}

// A lowered limit deletes nothing until it has stood for LIMIT_SETTLE_MS.
// Settings applies its fields live, so a limit can pass through values the
// user never meant ("30" days backspaced to "3" on the way to "14"); deleting
// a kept recording can't be undone, while keeping one a little longer costs
// nothing. Until the new limit settles, the looser of it and the limits in
// force before apply, to every prune (the save's own, the hourly one, a new
// recording's); each further change starts the wait again. A raised limit
// applies at once. Two minutes: long enough to finish correcting a value,
// short enough that a deliberate lower still applies right after.
const LIMIT_SETTLE_MS = 2 * 60 * 1000;
/** @type {{ limits: { maxAgeDays: number, maxMegabytes: number }, timer: ReturnType<typeof setTimeout> } | null} */
let held = null;
// startPruning's config and redraw, for the prune a settled limit runs.
/** @type {{getCfg: () => IpcSettings, onPruned: () => void} | null} */
let pruning = null;

/** @type {(a: import("./audio-store").Limits, b: import("./audio-store").Limits) => import("./audio-store").Limits} */
const looser = (a, b) => ({
  maxAgeDays: Math.max(a.maxAgeDays, b.maxAgeDays),
  maxMegabytes: Math.max(a.maxMegabytes, b.maxMegabytes),
});

// The limits pruning applies under `cfg` now.
/** @param {IpcSettings} cfg */
function limitsInForce(cfg) {
  const limits = limitsOf(cfg);
  return held ? looser(held.limits, limits) : limits;
}

// The limits went from `before` to `after` (a settings save).
/**
 * @param {import("./audio-store").Limits} before
 * @param {import("./audio-store").Limits} after
 */
function noteLimitsChange(before, after) {
  const limits = looser(held ? looser(held.limits, before) : before, after);
  if (held) clearTimeout(held.timer);
  held = null;
  if (limits.maxAgeDays === after.maxAgeDays && limits.maxMegabytes === after.maxMegabytes) return;
  const timer = setTimeout(() => {
    held = null;
    if (pruning && prune(pruning.getCfg()).length) pruning.onPruned();
  }, LIMIT_SETTLE_MS);
  timer.unref?.();
  held = { limits, timer };
}

function historyIds() {
  return new Set(history.list().map((entry) => entry.id));
}

// Whether a finished dictation's audio should be kept under `cfg`.
/** @param {IpcSettings} cfg */
function shouldKeep(cfg) {
  return cfg.recordings?.keep === true && cfg.history?.enabled === true;
}

/**
 * Keep `wav` as History entry `id`'s audio, a turn later so encryption and
 * the write never sit between the transcript and its paste. `onSaved` runs
 * after a recording is kept (Settings redraws the entry). Never throws; a
 * failure is logged and shown in Settings (status().lastError), and the
 * transcript is unaffected.
 *
 * @param {string | null | undefined} id the History entry's (none when History is off)
 * @param {Uint8Array} wav
 * @param {IpcSettings} cfg
 * @param {() => void} [onSaved]
 */
function keepLater(id, wav, cfg, onSaved = () => {}) {
  if (!id || !shouldKeep(cfg)) return;
  setImmediate(async () => {
    try {
      const result = await getStore().save(id, wav, { limits: limitsInForce(cfg), keepIds: historyIds() });
      if (result.ok) onSaved();
      else if (result.error !== "deleted") logger.warn("recording not kept:", result.error);
    } catch (err) {
      logger.warn("recording not kept:", /** @type {Error} */ (err).message);
    }
  });
}

/**
 * Apply the limits now (age, size, recordings whose entry is gone). With
 * `previous` (a settings save), a limit it lowers waits to settle first (see
 * LIMIT_SETTLE_MS).
 *
 * @param {IpcSettings} cfg
 * @param {IpcSettings | null} [previous]
 * @returns {string[]} the ids removed
 */
function prune(cfg, previous = null) {
  if (previous?.recordings) noteLimitsChange(limitsOf(previous), limitsOf(cfg));
  try {
    return getStore().prune({ ...limitsInForce(cfg), keepIds: historyIds() });
  } catch (err) {
    logger.warn("pruning kept recordings failed:", /** @type {Error} */ (err).message);
    return [];
  }
}

const PRUNE_EVERY_MS = 60 * 60 * 1000;
/** @type {ReturnType<typeof setInterval> | null} */
let pruneTimer = null;

// Prune at startup and hourly, whether or not keeping is on: turning it off
// never strands recordings past their limits. `onPruned` runs when something
// was removed (Settings redraws).
/**
 * @param {() => IpcSettings} getCfg
 * @param {() => void} [onPruned]
 */
function startPruning(getCfg, onPruned = () => {}) {
  pruning = { getCfg, onPruned };
  const run = () => {
    if (prune(getCfg()).length) onPruned();
  };
  run();
  if (pruneTimer) clearInterval(pruneTimer);
  pruneTimer = setInterval(run, PRUNE_EVERY_MS);
  pruneTimer.unref?.();
}

/**
 * Write `wav` to `dest` (a path the user picked) through a temp file, so a
 * failed write never leaves a truncated file under their chosen name. This
 * is the one place a recording leaves its encryption, and only by the user's
 * explicit choice. Returns { ok: true } or { ok: false, error: <code> }.
 *
 * The chosen folder may be writable by others, so the temp file has a random
 * name and is created exclusively ("wx"): a file or symlink already at that
 * path fails the export instead of being written through. Only a temp file
 * this call created is removed on failure.
 *
 * @param {Uint8Array} wav
 * @param {string} dest
 * @returns {IpcOk | IpcFailure}
 */
function exportWav(wav, dest, fsImpl = fs) {
  const tmp = path.join(path.dirname(dest), `.${path.basename(dest)}.${crypto.randomBytes(8).toString("hex")}.tmp`);
  let created = false;
  try {
    const fd = fsImpl.openSync(tmp, "wx", 0o600);
    created = true;
    try {
      fsImpl.writeFileSync(fd, wav);
    } finally {
      fsImpl.closeSync(fd);
    }
    fsImpl.renameSync(tmp, dest);
    return { ok: true };
  } catch (err) {
    if (created) {
      try {
        fsImpl.unlinkSync(tmp);
      } catch {
        // Already gone.
      }
    }
    return { ok: false, error: /** @type {NodeJS.ErrnoException} */ (err).code || "unknown error" };
  }
}

/**
 * Retranscription of a kept recording, owned by the History entry it belongs
 * to — not a dictation: it never pastes or copies anything, never adds a
 * History entry, and never touches the entry's original `raw`/`text`. The
 * result goes into `entry.retry` (history.setRetry), marked "done", "failed"
 * or "cancelled".
 *
 * One runs at a time (another asks get "busy"), only while no dictation is
 * running ("dictating"), and a dictation that starts cancels it (cancel()).
 * `seq` is a timestamp that only increases, so across restarts a later retry
 * always outranks an earlier one and history.setRetry drops a stale result.
 *
 * @param {{
 *   read: (id: string) => Promise<{ ok: boolean, wav?: Buffer, error?: string }>,
 *   transcribe: (wav: Buffer, signal: AbortSignal) => Promise<{ text: string, partial?: boolean }>,
 *   clean: (raw: string, signal: AbortSignal) => Promise<{ text: string, cleaned: boolean }>,
 *   setRetry: (id: string, retry: import("./history").Retry) => { ok: boolean, stored?: boolean, error?: string },
 *   canStart: () => boolean,
 *   now?: () => number,
 *   onSettled?: () => void,
 * }} deps
 */
function createRetranscriber({ read, transcribe, clean, setRetry, canStart, now = Date.now, onSettled = () => {} }) {
  /** @type {{id: string, controller: AbortController} | null} */
  let running = null;
  let lastSeq = 0;

  return {
    /**
     * @param {string} id
     * @returns {Promise<IpcRetranscribeResult>}
     */
    async run(id) {
      if (running) return { ok: false, error: "busy" };
      if (!canStart()) return { ok: false, error: "dictating" };
      // Claimed before the read: reading waits on the keyring (async
      // safeStorage), and another retry must be refused meanwhile.
      const controller = new AbortController();
      running = { id, controller };
      let audio;
      try {
        audio = await read(id);
      } catch (err) {
        audio = { ok: false, error: /** @type {NodeJS.ErrnoException | undefined} */ (err)?.code || "unreadable" };
      }
      if (!audio.ok) {
        running = null;
        return { ok: false, error: audio.error };
      }
      const seq = Math.max(now(), lastSeq + 1);
      lastSeq = seq;
      // `status` is set below on every path, before the retry leaves here.
      const retry = /** @type {import("./history").Retry} */ ({ seq, at: new Date(now()).toISOString() });
      try {
        // A dictation that started during the read cancelled this already.
        if (controller.signal.aborted) throw cancelledError("cancelled");
        // A read that is ok carries the audio.
        const { text: raw, partial } = await transcribe(/** @type {Buffer} */ (audio.wav), controller.signal);
        if (controller.signal.aborted) throw cancelledError("cancelled");
        Object.assign(retry, { raw, text: raw, cleaned: false });
        if (raw) Object.assign(retry, await clean(raw, controller.signal));
        if (controller.signal.aborted) throw cancelledError("cancelled");
        retry.status = "done";
        if (partial) retry.incomplete = true;
      } catch (err) {
        for (const field of /** @type {("raw" | "text" | "cleaned")[]} */ (["raw", "text", "cleaned"]))
          delete retry[field];
        retry.status = controller.signal.aborted ? "cancelled" : "failed";
        if (retry.status === "failed")
          retry.error = String(/** @type {Error | undefined} */ (err)?.message || err).slice(0, 300);
      } finally {
        running = null;
        try {
          onSettled();
        } catch {
          // Housekeeping only.
        }
      }
      const saved = setRetry(id, retry);
      if (!saved.ok) return { ok: false, error: saved.error, retry };
      return { ok: true, stored: saved.stored, retry };
    },
    /** Cancel the running retry, if any; true when there was one. */
    cancel() {
      if (!running) return false;
      running.controller.abort();
      return true;
    },
    running: () => running?.id ?? null,
  };
}

module.exports = {
  getStore,
  shouldKeep,
  keepLater,
  prune,
  startPruning,
  exportWav,
  createRetranscriber,
  limitsOf,
  LIMIT_SETTLE_MS,
};
