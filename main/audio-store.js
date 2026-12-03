// Retained dictation audio (#343): an opt-in, encrypted, size- and
// age-limited store of each dictation's WAV, keyed by its History entry id
// (main/history.js, the id contract), so Settings → History can replay,
// export and retranscribe it — after a restart too.
//
// Off by default. With retention never turned on nothing here writes: no
// directory, no key, no file. Turned off later, no new recording is kept;
// those already kept stay until their limits or a delete remove them. The in-memory failed-take retry (#293, main/failed-take.js)
// is separate and unchanged.
//
// On disk, under <userData>/audio/ (directory 0700, files 0600):
//
//   key.json          { "version": 1, "wrapped": "<base64>" } — a random
//                     256-bit data key, base64, encrypted by Electron
//                     safeStorage (the OS keychain: Keychain, DPAPI, Secret
//                     Service/KWallet). Only the wrapped form is ever stored.
//                     Wrapped and unwrapped with the async safeStorage API
//                     (the sync one is deprecated in Electron 45, removed in
//                     46); a key file the sync encryptString wrote unwraps
//                     the same. Rewrapped when safeStorage asks
//                     (`shouldReEncrypt`); the data key never changes, so
//                     the recordings stay readable.
//   <entryId>.wav.enc one recording, format v1:
//                       "EHAU" magic (4 bytes) · version 0x01 (1) ·
//                       IV (12) · AES-256-GCM tag (16) · ciphertext
//                     The GCM additional data is magic + version + entry id,
//                     so a file copied or renamed onto another entry fails to
//                     authenticate instead of playing the wrong words.
//                     A file with an unknown magic or version is reported
//                     unreadable (a newer build's format), never rewritten,
//                     and still deletable and still expires.
//
// Fail closed: retention can only turn on where safeStorage is real OS-backed
// encryption (secret-store.storageStatus — on Linux, "basic_text" is a
// password hardcoded into Chromium and counts as unavailable). Audio is never
// written in plaintext. A key file that exists but can't be unwrapped (keyring
// locked or replaced, userData copied from another machine) makes existing
// audio unreadable and stops new recordings being kept, with the reason in
// status(); the key file is never replaced on its own, so a keyring that
// unlocks later gets the audio back. Deleting all recordings removes the key
// too, and the next kept recording starts a new one.
//
// Writes go to a temp file then rename, so a crash, a full disk or a refused
// write never leaves a truncated recording behind: the temp file is removed,
// the failure is logged and kept in status().lastError for Settings, and the
// transcript (already in History) is unaffected.
//
// Limits: recordings older than maxAgeDays (by the time they were written)
// go first, then the oldest until the total fits maxMegabytes, and any
// recording whose History entry no longer exists (deleted, cleared, or pushed
// out by History's own entry limit). A single recording bigger than the whole
// budget is not kept.

const crypto = require("node:crypto");
const nodeFs = require("node:fs");
const { writeFileAtomic } = require("./util/atomic-write");
const path = require("node:path");
const secretStore = require("./secret-store");

const MAGIC = Buffer.from("EHAU", "ascii");
const FORMAT_VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + 1 + IV_BYTES + TAG_BYTES;
const KEY_FILE = "key.json";
const KEY_FILE_VERSION = 1;
const SUFFIX = ".wav.enc";
const DAY_MS = 24 * 60 * 60 * 1000;
const MB = 1024 * 1024;
// History's id pattern; anything else is never turned into a path.
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * @param {unknown} id
 * @returns {id is string}
 */
function isValidId(id) {
  return typeof id === "string" && ID_PATTERN.test(id);
}

/** @param {string} id */
function aad(id) {
  return Buffer.concat([MAGIC, Buffer.from([FORMAT_VERSION]), Buffer.from(id, "utf8")]);
}

// Bytes encrypted or decrypted per step. Each step's output is copied
// straight into the one result buffer: an hour of audio is 115 MB, and
// concatenating the cipher's whole output — twice, for the header — held
// three more copies of it at once (#427 M7).
const CRYPT_STEP = 1024 * 1024;

// Run `bytes` through a GCM cipher or decipher into `out` from `at`; returns
// where the output ended. GCM is a stream mode: output is as long as input.
/**
 * @param {{update(data: Uint8Array): Buffer, final(): Buffer}} c
 * @param {Uint8Array} bytes
 * @param {Buffer} out
 * @param {number} at
 * @returns {number}
 */
function cryptInto(c, bytes, out, at) {
  for (let i = 0; i < bytes.length; i += CRYPT_STEP) at += c.update(bytes.subarray(i, i + CRYPT_STEP)).copy(out, at);
  return at + c.final().copy(out, at);
}

// Pure: seal one WAV for entry `id` with the 32-byte `key`.
/**
 * @param {Uint8Array} wav
 * @param {Buffer} key
 * @param {string} id
 */
function seal(wav, key, id) {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad(id));
  // allocUnsafe: the header and the ciphertext together cover every byte
  // (the subarray below drops any tail a cipher didn't fill).
  const out = Buffer.allocUnsafe(HEADER_BYTES + wav.length);
  MAGIC.copy(out, 0);
  out[MAGIC.length] = FORMAT_VERSION;
  iv.copy(out, MAGIC.length + 1);
  const end = cryptInto(cipher, wav, out, HEADER_BYTES);
  cipher.getAuthTag().copy(out, MAGIC.length + 1 + IV_BYTES);
  return out.subarray(0, end);
}

// Whether `head` starts like a recording this build can read.
/** @param {Buffer} head */
function knownFormat(head) {
  return head.length >= HEADER_BYTES && head.subarray(0, 4).equals(MAGIC) && head[4] === FORMAT_VERSION;
}

// Pure: the WAV inside `file`, or throws an Error with `code` "unreadable".
/**
 * @param {Buffer} file
 * @param {Buffer} key
 * @param {string} id
 * @returns {Buffer}
 */
function open(file, key, id) {
  /** @param {string} why */
  const fail = (why) => Object.assign(new Error(`recording is unreadable: ${why}`), { code: "unreadable" });
  if (!knownFormat(file)) throw fail("unknown format");
  const iv = file.subarray(5, 5 + IV_BYTES);
  const tag = file.subarray(5 + IV_BYTES, HEADER_BYTES);
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(aad(id));
    decipher.setAuthTag(tag);
    const body = file.subarray(HEADER_BYTES);
    const out = Buffer.allocUnsafe(body.length);
    // final() throws on a bad tag, so no unauthenticated bytes are returned.
    return out.subarray(0, cryptInto(decipher, body, out, 0));
  } catch {
    throw fail("damaged, or sealed with another key");
  }
}

// Why retention can't run here, for Settings, or null when it can.
/**
 * @param {{secure: boolean, backend?: string | null}} status secret-store.storageStatus
 * @param {string} platform
 * @returns {string | null}
 */
function insecureReason(status, platform) {
  if (status.secure) return null;
  if (platform === "linux") {
    return status.backend && status.backend !== "unknown"
      ? `No system keyring is available (storage backend "${status.backend}"), so recordings can't be encrypted.`
      : "No system keyring is available, so recordings can't be encrypted.";
  }
  return "This system's secure storage isn't available, so recordings can't be encrypted.";
}

/**
 * A recording on disk.
 *
 * @typedef {{id: string, file: string, bytes: number, mtimeMs: number}} Entry
 */

/**
 * The data key, or why there is none: "insecure", "locked", "lost", "no-key",
 * "cleared" (loadKey), or "none" (status).
 *
 * @typedef {{key?: Buffer, error?: string}} KeyResult
 */

/**
 * What the limits allow: settings.recordings's maxAgeDays and maxMegabytes.
 *
 * @typedef {{maxAgeDays: number, maxMegabytes: number}} Limits
 */

/**
 * @param {{
 *   dir: () => string,             // <userData>/audio, resolved lazily
 *   safeStorage: () => Electron.SafeStorage|null, // Electron safeStorage once ready, else null
 *   platform?: string,
 *   now?: () => number,
 *   fs?: typeof import("node:fs"),
 *   log?: { warn: Function },
 * }} options
 */
function createAudioStore({
  dir,
  safeStorage,
  platform = process.platform,
  now = Date.now,
  fs = nodeFs,
  log = console,
}) {
  // The unwrapped data key, once read or made. `keyProblem` is why it can't
  // be: "locked" (a key file exists but won't unwrap) or "lost" (no key file,
  // but recordings sealed with one) — sticky until the user deletes all
  // recordings or the app restarts.
  /** @type {Buffer | null} */
  let dataKey = null;
  /** @type {string | null} */
  let keyProblem = null;
  /** @type {{code: string, at: string} | null} */
  let lastError = null;
  // Key loads run one at a time: two saves racing to create a key would each
  // write one, and the first recording would be sealed with a key nobody
  // keeps. `generation` moves on with clear(), so a load still in flight
  // then can't bring back the key it deleted.
  /** @type {Promise<unknown>} */
  let keyQueue = Promise.resolve();
  let generation = 0;

  /** @param {string} id */
  const fileFor = (id) => path.join(dir(), `${id}${SUFFIX}`);

  async function storage() {
    const ss = safeStorage();
    const status = await secretStore.storageStatus(ss, platform);
    return { ss, status, reason: insecureReason(status, platform) };
  }

  function ensureDir() {
    fs.mkdirSync(dir(), { recursive: true, mode: 0o700 });
    // mkdir's mode doesn't apply to a directory that already existed, and
    // the umask can widen it; neither may leave the audio readable by others.
    if (platform !== "win32") fs.chmodSync(dir(), 0o700);
  }

  /**
   * @param {string} file
   * @param {string | Buffer} data
   */
  function writeAtomic(file, data) {
    writeFileAtomic(file, data, { fs });
  }

  // The data key, unwrapping or (with `create`) making it. Resolves to
  // { key } or { error: "insecure" | "locked" | "lost" | "no-key" | "cleared" }.
  /**
   * @param {{create?: boolean}} [options]
   * @returns {Promise<KeyResult>}
   */
  async function loadKey({ create = false } = {}) {
    // Asked every time, cached key or not: fail closed means no reads or
    // writes while the OS secure storage is unavailable, even after a key
    // was unwrapped earlier in this session.
    const { ss, status } = await storage();
    if (!status.secure || !ss) return { error: "insecure" };
    if (dataKey) return { key: dataKey };
    if (keyProblem) return { error: keyProblem };
    const run = keyQueue.then(() => loadKeyNow(ss, create));
    keyQueue = run.catch(() => {});
    return run;
  }

  /**
   * @param {Electron.SafeStorage} ss
   * @param {boolean} create
   * @returns {Promise<KeyResult>}
   */
  async function loadKeyNow(ss, create) {
    // Another load may have settled it while this one waited.
    if (dataKey) return { key: dataKey };
    if (keyProblem) return { error: keyProblem };
    const gen = generation;
    const keyPath = path.join(dir(), KEY_FILE);
    let stored = null;
    try {
      stored = JSON.parse(fs.readFileSync(keyPath, "utf8"));
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code !== "ENOENT") {
        // Present but unreadable or not JSON: treated as a lost key, never
        // overwritten — the audio it seals stays for a later fix or a delete.
        keyProblem = "locked";
        log.warn(
          "audio key file unreadable:",
          /** @type {NodeJS.ErrnoException} */ (err).code || /** @type {NodeJS.ErrnoException} */ (err).message
        );
        return { error: keyProblem };
      }
    }
    if (stored) {
      try {
        if (stored.version !== KEY_FILE_VERSION || typeof stored.wrapped !== "string")
          throw new Error("unknown key file format");
        const { result, shouldReEncrypt } = await ss.decryptStringAsync(Buffer.from(stored.wrapped, "base64"));
        const key = Buffer.from(result, "base64");
        if (key.length !== 32) throw new Error("wrong key length");
        if (gen !== generation) return { error: "cleared" };
        dataKey = key;
        if (shouldReEncrypt) await rewrap(ss, key, keyPath, gen);
        return { key };
      } catch (err) {
        if (gen !== generation) return { error: "cleared" };
        keyProblem = "locked";
        log.warn("audio key could not be unwrapped:", /** @type {Error} */ (err).message);
        return { error: keyProblem };
      }
    }
    // No key file, but recordings: the key was deleted or lost. A new key
    // would make Settings look healthy while those stay unreadable for good,
    // so nothing new is kept until the user deletes all recordings. Checked
    // before `create`, so status() says so right after a restart too.
    if (entries().length > 0) {
      keyProblem = "lost";
      log.warn("audio key file missing while recordings remain");
      return { error: keyProblem };
    }
    if (!create) return { error: "no-key" };
    const key = crypto.randomBytes(32);
    const wrapped = (await ss.encryptStringAsync(key.toString("base64"))).toString("base64");
    if (gen !== generation) return { error: "cleared" };
    ensureDir();
    writeAtomic(keyPath, JSON.stringify({ version: KEY_FILE_VERSION, wrapped }));
    dataKey = key;
    return { key };
  }

  // Rewrap the same data key as safeStorage asked (a rotated or stronger
  // keyring key). Best effort: the old wrapping still unwraps, so a failure
  // only means asking again next launch.
  /**
   * @param {Electron.SafeStorage} ss
   * @param {Buffer} key
   * @param {string} keyPath
   * @param {number} gen
   */
  async function rewrap(ss, key, keyPath, gen) {
    try {
      const wrapped = (await ss.encryptStringAsync(key.toString("base64"))).toString("base64");
      if (gen !== generation) return;
      writeAtomic(keyPath, JSON.stringify({ version: KEY_FILE_VERSION, wrapped }));
    } catch (err) {
      log.warn("audio key could not be rewrapped:", /** @type {Error} */ (err).message);
    }
  }

  // Every recording on disk: [{ id, file, bytes, mtimeMs }], oldest first.
  // Temp files and anything not named like a recording are skipped.
  /** @returns {Entry[]} */
  function entries() {
    let names;
    try {
      names = fs.readdirSync(dir());
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code === "ENOENT") return [];
      throw err;
    }
    const out = [];
    for (const name of names) {
      if (!name.endsWith(SUFFIX)) continue;
      const id = name.slice(0, -SUFFIX.length);
      if (!isValidId(id)) continue;
      const file = path.join(dir(), name);
      try {
        const st = fs.statSync(file);
        if (st.isFile()) out.push({ id, file, bytes: st.size, mtimeMs: st.mtimeMs });
      } catch {
        // Removed between the listing and the stat.
      }
    }
    return out.sort((a, b) => a.mtimeMs - b.mtimeMs);
  }

  /** @param {string} file */
  function unlinkQuiet(file) {
    try {
      fs.unlinkSync(file);
      return true;
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code === "ENOENT") return true;
      log.warn(
        "could not delete a kept recording:",
        /** @type {NodeJS.ErrnoException} */ (err).code || /** @type {NodeJS.ErrnoException} */ (err).message
      );
      return false;
    }
  }

  /**
   * Delete what the limits no longer allow: recordings older than the age
   * limit, ones whose History entry is gone (`keepIds`, when given), then the
   * oldest until the total plus `reserve` bytes fits the size limit.
   * Returns the ids removed.
   *
   * @param {Limits & {keepIds?: Set<string> | null, reserve?: number}} limits
   */
  function prune(limits) {
    return pruneTo(limits).removed;
  }

  // prune(), also reporting whether `reserve` more bytes now fit the size
  // limit: false when a recording that had to go couldn't be deleted (held
  // open) or the directory couldn't be listed.
  /**
   * @param {Limits & {keepIds?: Set<string> | null, reserve?: number}} limits
   * @returns {{removed: string[], fits: boolean}}
   */
  function pruneTo({ maxAgeDays, maxMegabytes, keepIds = null, reserve = 0 }) {
    /** @type {string[]} */
    const removed = [];
    let list;
    try {
      list = entries();
    } catch (err) {
      log.warn(
        "could not list kept recordings:",
        /** @type {NodeJS.ErrnoException} */ (err).code || /** @type {NodeJS.ErrnoException} */ (err).message
      );
      return { removed, fits: false };
    }
    const cutoff = now() - maxAgeDays * DAY_MS;
    const live = [];
    for (const item of list) {
      const orphan = keepIds && !keepIds.has(item.id);
      if ((item.mtimeMs < cutoff || orphan) && unlinkQuiet(item.file)) removed.push(item.id);
      else live.push(item);
    }
    const budget = maxMegabytes * MB;
    let total = live.reduce((sum, item) => sum + item.bytes, 0);
    for (const item of live) {
      if (total + reserve <= budget) break;
      if (unlinkQuiet(item.file)) {
        removed.push(item.id);
        total -= item.bytes;
      }
    }
    return { removed, fits: total + reserve <= budget };
  }

  return {
    /**
     * Keep `wav` for History entry `id`. `limits` = { maxAgeDays,
     * maxMegabytes }, `keepIds` = the ids still in History. Never throws:
     * resolves to { ok: true } or { ok: false, error }, where error is
     * "insecure", "locked", "lost", "too-large", "over-limit" (older
     * recordings that had to go couldn't be deleted), "invalid-id", "deleted" (the
     * entry left History first; not an error) or a file-system code
     * (ENOSPC, EACCES, …), which status().lastError also reports.
     *
     * @param {string} id
     * @param {Uint8Array} wav
     * @param {{limits: Limits, keepIds?: Set<string> | null}} options
     * @returns {Promise<{ok: boolean, error?: string}>}
     */
    async save(id, wav, { limits, keepIds = null }) {
      /** @param {string} error */
      const fail = (error) => {
        lastError = { code: error, at: new Date(now()).toISOString() };
        return { ok: false, error };
      };
      if (!isValidId(id)) return fail("invalid-id");
      // Deleted (or cleared) between the dictation and this write: keeping
      // its audio would bring back what the user just removed.
      if (keepIds && !keepIds.has(id)) return { ok: false, error: "deleted" };
      try {
        const gen = generation;
        const { key, error } = await loadKey({ create: true });
        // Everything was deleted while the key loaded: keeping this one would
        // bring back what the user just removed.
        if (error === "cleared" || gen !== generation) return { ok: false, error: "deleted" };
        // No key: loadKey said why.
        if (!key) return fail(/** @type {string} */ (error));
        const sealed = seal(wav, key, id);
        if (sealed.length > limits.maxMegabytes * MB) return fail("too-large");
        // Make room first, so the new recording fits the budget it is judged
        // by. Room that couldn't be made (an old recording held open) means
        // this one isn't kept: the limit is the user's, not a suggestion.
        if (!pruneTo({ ...limits, keepIds, reserve: sealed.length }).fits) return fail("over-limit");
        writeAtomic(fileFor(id), sealed);
        lastError = null;
        return { ok: true };
      } catch (err) {
        log.warn(
          "could not keep the recording:",
          /** @type {NodeJS.ErrnoException} */ (err).code || /** @type {NodeJS.ErrnoException} */ (err).message
        );
        return fail(/** @type {NodeJS.ErrnoException} */ (err).code || "unknown error");
      }
    },

    /**
     * The WAV kept for `id`: { ok: true, wav } or { ok: false, error } with
     * error "missing" (none kept, or deleted/expired), "unreadable" (damaged,
     * unknown format, or the key can't be unwrapped), "insecure" (no secure
     * storage now) or a file-system code.
     *
     * @param {string} id
     * @returns {Promise<(IpcOk & {wav: Buffer}) | IpcFailure>}
     */
    async read(id) {
      if (!isValidId(id)) return { ok: false, error: "missing" };
      let file;
      try {
        file = fs.readFileSync(fileFor(id));
      } catch (err) {
        return {
          ok: false,
          error:
            /** @type {NodeJS.ErrnoException} */ (err).code === "ENOENT"
              ? "missing"
              : /** @type {NodeJS.ErrnoException} */ (err).code || "unknown error",
        };
      }
      const { key, error } = await loadKey();
      if (!key) return { ok: false, error: error === "insecure" ? "insecure" : "unreadable" };
      try {
        return { ok: true, wav: open(file, key, id) };
      } catch (err) {
        return { ok: false, error: /** @type {NodeJS.ErrnoException} */ (err).code || "unreadable" };
      }
    },

    /**
     * Without decrypting, per id: "kept" (a format this build reads, and a
     * key to read it with — damage inside the ciphertext only shows when it
     * is read), "unreadable" (known unreadable: unknown format, truncated, or
     * no usable key), or null (nothing kept).
     *
     * @param {string[]} ids
     */
    async availability(ids) {
      /** @type {Record<string, "kept" | "unreadable" | null>} */
      const out = {};
      const keyOk = Boolean((await loadKey()).key);
      for (const id of ids) {
        if (!isValidId(id)) continue;
        let head = null;
        let fd = null;
        try {
          fd = fs.openSync(fileFor(id), "r");
          head = Buffer.alloc(HEADER_BYTES);
          const n = fs.readSync(fd, head, 0, HEADER_BYTES, 0);
          head = head.subarray(0, n);
        } catch {
          head = null;
        } finally {
          if (fd !== null) fs.closeSync(fd);
        }
        out[id] = head === null ? null : keyOk && knownFormat(head) ? "kept" : "unreadable";
      }
      return out;
    },

    /**
     * Delete the recording kept for `id`; true when none is left.
     *
     * @param {string} id
     */
    remove(id) {
      if (!isValidId(id)) return true;
      return unlinkQuiet(fileFor(id));
    },

    /**
     * Delete every recording and the key: { ok: true } or { ok: false, error }
     * when something couldn't be deleted (what could be, is).
     *
     * @returns {IpcOk | IpcFailure}
     */
    clear() {
      /** @type {string | null} */
      let failed = null;
      /** @type {string[]} */
      let names = [];
      try {
        names = fs.readdirSync(dir());
      } catch (err) {
        if (/** @type {NodeJS.ErrnoException} */ (err).code !== "ENOENT")
          return { ok: false, error: /** @type {NodeJS.ErrnoException} */ (err).code || "unknown error" };
      }
      // Recordings (and stray temp files) first; the key only once all of
      // them are gone, so a partial failure never strands a recording
      // without the key that reads it. What is left can be deleted again.
      for (const name of names.filter((n) => n !== KEY_FILE)) {
        try {
          fs.unlinkSync(path.join(dir(), name));
        } catch (err) {
          if (/** @type {NodeJS.ErrnoException} */ (err).code !== "ENOENT")
            failed = /** @type {NodeJS.ErrnoException} */ (err).code || "unknown error";
        }
      }
      if (!failed && names.includes(KEY_FILE)) {
        try {
          fs.unlinkSync(path.join(dir(), KEY_FILE));
        } catch (err) {
          if (/** @type {NodeJS.ErrnoException} */ (err).code !== "ENOENT")
            failed = /** @type {NodeJS.ErrnoException} */ (err).code || "unknown error";
        }
      }
      if (!failed) {
        generation++;
        dataKey = null;
        keyProblem = null;
        lastError = null;
      }
      return failed ? { ok: false, error: failed } : { ok: true };
    },

    prune,

    /**
     * What Settings shows: { secure, reason, key: "ok"|"locked"|"lost"|"none",
     * count, bytes, lastError }.
     * @returns {Promise<IpcRecordingsStatus>}
     */
    async status() {
      const { status, reason } = await storage();
      /** @type {Entry[]} */
      let list = [];

      try {
        list = entries();
      } catch {
        // Reported as none; the next write or prune logs the cause.
      }
      /** @type {{ key?: Buffer, error?: string }} */
      let key = { error: "insecure" };
      if (status.secure) {
        try {
          key = await loadKey();
        } catch {
          // The key check lists the folder too; unlistable, it can't say.
          key = { error: "none" };
        }
      }
      return {
        secure: status.secure,
        reason,
        key: key.key ? "ok" : key.error === "locked" || key.error === "lost" ? key.error : "none",
        count: list.length,
        bytes: list.reduce((sum, item) => sum + item.bytes, 0),
        lastError,
      };
    },
  };
}

module.exports = { createAudioStore, seal, open, insecureReason, FORMAT_VERSION, HEADER_BYTES, SUFFIX, KEY_FILE };
