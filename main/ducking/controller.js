// Lowers other apps' playback while Earheart is capturing, and puts it back.
//
// Pure of Electron: the OS backends (./backends.js), the marker store and the
// settings come in as arguments, so the whole lifecycle is unit-tested with a
// fake backend (test/ducking.test.js).
//
// Owners: every capture that wants the output lowered holds an owner key
// (setCapturing(owner, true)) and gives it back (setCapturing(owner, false)).
// The output is lowered while at least one owner holds it and the setting is
// on, and restored when the last one lets go — so overlapping sessions never
// lower twice or restore early, and a pause (owner released) restores until
// the resume takes it again.
//
// Work is serialized on one promise chain and setCapturing() never waits on
// it: the record → transcribe pipeline only flips a flag (golden rule 8 — a
// slow, failing or missing OS tool can't cost a dictation). Each pass compares
// what is wanted with what is held, so a burst of events collapses into the
// last one.
//
// Speed (#369): the lowering starts when the first samples arrive — the
// moment the overlay says "Listening…" — so only read() and write() may stand
// between that and the quieter output. The tool is probed (and on Windows its
// helper started) by prepare(), at launch and when the setting is turned on,
// never at the first take.
//
// Ownership: the restore writes the prior volume only when the device still
// reads exactly the level it read back after our set (in the tool's own
// units, see `same` in backends.js) — the readback, not the asked-for level,
// since a device with hardware steps holds the nearest step (#427 M6). A
// marker whose set was never read back (a crash in between) is `unconfirmed`
// and judged by the backend's late-reading rule (`holds`: still the asked-for
// level within the device's own step) instead. A user who moved the volume during the take keeps their
// level; a muted output is never touched (and a mute during the take is left
// alone: only the level is restored). The restore addresses the device that
// was lowered, never whichever is the default now, so an output-device
// switch leaves the new device alone.
//
// Crash safety: before the volume is lowered a marker (mechanism, device,
// prior, target) is saved; it is cleared once the restore is settled. A
// marker found at launch is recovered by the same ownership rule. A backend
// that only reaches the default device (macOS) keeps the marker while another
// device is the default, and recovers it once the lowered device is back.

const MARKER_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// A probe that failed for a reason that can pass (the audio server not up yet
// at login, a PowerShell start that timed out under load) is tried again by the
// next pick() — a take, getStatus, prepare — once this long has passed; a
// missing tool or an unsupported platform is final.
const PROBE_RETRY_MS = 30 * 1000;

/** @typedef {import("./backends").DuckBackend} DuckBackend */
/** @typedef {import("./backends").DuckRaw} DuckRaw */
/** @typedef {import("./backends").DuckReading<DuckRaw>} DuckReading */

/**
 * What is lowered: the device, its level before, and the level after our set
 * (the readback, or the asked-for level while `unconfirmed`).
 * @typedef {{ device: string, prior: DuckRaw, target: DuckRaw, unconfirmed?: boolean }} DuckHeld
 */

/**
 * The restore marker on disk: a DuckHeld plus the backend and when.
 * @typedef {DuckHeld & { mechanism: string, at: number }} DuckMarker
 */

/**
 * @typedef {{ load(): DuckMarker | null, save(entry: DuckMarker): void, clear(): void }} DuckStore
 */

// Whether a reading taken long after a set of `asked` still shows that set:
// the backend's `holds` (within the device's own step), else its `matches`
// without the prior, whose "nearer the asked-for level" rule is only for the
// readback right after the set.
/**
 * @param {DuckBackend} backend
 * @param {DuckReading} reading
 * @param {DuckRaw} asked
 */
function stillHeld(backend, reading, asked) {
  return typeof backend.holds === "function"
    ? backend.holds(reading.raw, asked, reading.step)
    : backend.matches(reading.raw, asked);
}

/**
 * @typedef {{ info?: (msg: string) => void, warn?: (msg: string) => void }} DuckLogger
 */

/**
 * @param {{ backends: DuckBackend[], store: DuckStore, getConfig: () => { enabled?: boolean, levelPercent?: number },
 *   logger?: DuckLogger, now?: () => number }} deps
 */
function createDucker({ backends, store, getConfig, logger = console, now = Date.now }) {
  /** @type {Set<string>} */
  const owners = new Set();
  /** @type {Promise<DuckBackend | null> | null} */
  let backendPromise = null;
  /** @type {number | null} */
  let retryAt = null; // when a passing probe failure may be tried again
  /** @type {DuckBackend | null} */
  let backend = null;
  /** @type {DuckHeld | null} */
  let held = null; // { device, prior, target } while the output is lowered
  let skipped = false; // decided not to lower for the current capture span
  let closed = false;
  let chain = Promise.resolve();
  let pending = 0;
  /** @type {Omit<IpcDuckingStatus, "enabled">} */
  const status = {
    available: null, // null until probed
    mechanism: null,
    reason: "",
    state: "idle", // idle | lowered | skipped | pending (a restore waits for its device)
    detail: "",
    lastError: "",
    // Advice that outlives the take (not a failure): set when a macOS output
    // switch landed mid-lowering, kept through the restore — when the user
    // needs it — and cleared when the next lowering starts.
    notice: "",
  };

  // The first backend whose tool answers. Cached, including "none" — but a
  // failure that can pass is probed again after PROBE_RETRY_MS (#369: the probe
  // now runs at launch, which with start-on-login can be before the audio
  // server is up).
  function pick() {
    if (backendPromise && retryAt !== null && now() >= retryAt) {
      backendPromise = null;
      retryAt = null;
    }
    if (!backendPromise) {
      backendPromise = (async () => {
        let reason = backends.length ? "" : "not supported on this platform";
        let final = true; // every candidate missing, or none at all
        for (const candidate of backends) {
          try {
            await candidate.probe();
            backend = candidate;
            status.available = true;
            status.mechanism = candidate.name;
            status.reason = "";
            return candidate;
          } catch (err) {
            const missing =
              /** @type {NodeJS.ErrnoException | undefined} */ (err)?.code === "ENOENT" ||
              /ENOENT/.test(/** @type {Error | undefined} */ (err)?.message || "");
            if (!missing) final = false;
            reason = missing
              ? `${candidate.name} not found`
              : `${candidate.name}: ${/** @type {Error | undefined} */ (err)?.message || err}`;
          }
        }
        if (!final) retryAt = now() + PROBE_RETRY_MS;
        status.available = false;
        status.reason = reason;
        logger.warn?.(`audio ducking unavailable: ${reason}`);
        return null;
      })();
    }
    return backendPromise;
  }

  const config = () => {
    const cfg = getConfig() || {};
    const level = Number.isFinite(cfg.levelPercent) ? cfg.levelPercent : 20;
    return { enabled: !!cfg.enabled, fraction: Math.min(1, Math.max(0, /** @type {number} */ (level) / 100)) };
  };
  const wanted = () => !closed && owners.size > 0 && config().enabled;

  /**
   * @param {string} where
   * @param {unknown} err
   */
  function fail(where, err) {
    status.lastError = `${where}: ${/** @type {Error | undefined} */ (err)?.message || err}`;
    logger.warn?.(`audio ducking: ${status.lastError}`);
  }

  // Whether the marker is on disk. Only after pick() found the backend.
  /** @param {DuckHeld} entry */
  function saveMarker(entry) {
    try {
      store.save({ ...entry, mechanism: /** @type {DuckBackend} */ (backend).name, at: now() });
      return true;
    } catch (err) {
      fail("could not save the restore marker", err);
      return false;
    }
  }
  function clearMarker() {
    try {
      store.clear();
    } catch (err) {
      fail("could not clear the restore marker", err);
    }
  }
  function loadMarker() {
    try {
      return store.load();
    } catch {
      return null;
    }
  }

  // Put a marker's device back when it still sits at the lowered level.
  // Resolves "restored" | "changed" | "gone" | "elsewhere" (a non-addressable
  // backend whose default device is another one: nothing was touched).
  // `unconfirmed`: `target` is the level that was asked for, never read back
  // (a crash before the readback, a set that timed out unreadable, a macOS
  // switch). A device with hardware steps (#427 M6) holds the nearest step,
  // not that value, so the backend's late-reading rule (`holds`) decides:
  // within the device's step of the asked-for level, never "nearer it than
  // the prior", which would take a level the user set since as ours.
  // Only once pick() has found the backend (a marker's mechanism matched, or
  // the lowering that set `held`).
  /** @param {DuckHeld} entry */
  async function settle({ device, prior, target, unconfirmed }) {
    const cur = await /** @type {DuckBackend} */ (backend).read(device);
    if (!cur) return "gone";
    if (cur.device !== device) return "elsewhere";
    const ours = unconfirmed
      ? stillHeld(/** @type {DuckBackend} */ (backend), cur, target)
      : /** @type {DuckBackend} */ (backend).same(cur.raw, target);
    if (!ours) return "changed";
    const after = await /** @type {DuckBackend} */ (backend).write(device, prior);
    if (!after) return "gone";
    // macOS: the default moved between the read and the set. The marker stays
    // and the lowered device is settled again once it is back.
    return after.device === device ? "restored" : "elsewhere";
  }

  // A marker left by a crash, a failed restore, or a device switch on a
  // backend that can't address the lowered device.
  async function recoverMarker() {
    const marker = loadMarker();
    if (!marker) return;
    if (!marker.mechanism || now() - (marker.at || 0) > MARKER_MAX_AGE_MS) return clearMarker();
    const b = await pick();
    if (!b || b.name !== marker.mechanism) return clearMarker();
    try {
      const result = await settle(marker);
      if (result === "elsewhere") return; // try again when that device is back
      logger.info?.(`audio ducking: earlier lowering ${result === "restored" ? "restored" : `left as is (${result})`}`);
      clearMarker();
    } catch (err) {
      fail("could not restore an earlier lowering", err);
    }
  }

  // Not lowering for the rest of this capture span, and why (Settings shows it).
  /** @param {string} detail */
  function skip(detail) {
    skipped = true;
    status.state = "skipped";
    status.detail = detail;
  }

  async function lower() {
    status.notice = "";
    const b = await pick();
    if (!b) {
      skip(status.reason);
      return;
    }
    // A marker still pending (macOS device switch, failed restore) comes first,
    // so its prior level is never mistaken for the user's.
    if (loadMarker()) await recoverMarker();
    if (loadMarker()) {
      skip("an earlier lowering is still waiting to be restored");
      return;
    }
    let cur;
    try {
      // read() without a device never resolves null.
      cur = /** @type {DuckReading} */ (await b.read());
    } catch (err) {
      skip("could not read the output volume");
      return fail("could not read the output volume", err);
    }
    if (cur.volume === null) {
      skip("the output device has no volume control");
      return;
    }
    if (cur.muted || cur.volume <= 0) {
      skip("output is muted, left as is");
      return;
    }
    const targetRaw = b.scale(cur.raw, config().fraction);
    if (b.same(targetRaw, cur.raw)) {
      skip("output already at or below the lowered level");
      return;
    }
    // The marker lands before the volume moves: a crash in between restores
    // (or, the write never having landed, finds the volume changed and leaves it).
    // No marker, no lowering: a crash would leave nothing to restore from.
    // It holds the asked-for level until the readback replaces it.
    if (!saveMarker({ device: cur.device, prior: cur.raw, target: targetRaw, unconfirmed: true })) {
      return skip("could not save the restore marker");
    }
    let after;
    try {
      after = await b.write(cur.device, targetRaw);
    } catch (err) {
      fail("could not lower the output volume", err);
      // The write may have landed (a timeout) or not: look. Still the prior
      // level → nothing is held. What was asked for → hold that readback.
      // Unreadable, or (macOS) another device is the default now → hold the
      // asked-for level, unconfirmed, and keep the marker (the restore writes
      // only if the backend takes what reads back for that set; a switched
      // device is recovered when it is back). Anything else on this device is someone else's change:
      // leave it, and hold nothing.
      /** @type {DuckReading | null} */
      let seen = null;
      try {
        seen = await b.read(cur.device);
      } catch {}
      // `mine` implies `seen` was read (tsc can't follow the alias on a let).
      const mine = seen && seen.device === cur.device;
      if (mine && b.same(/** @type {DuckReading} */ (seen).raw, cur.raw)) {
        clearMarker();
        return skip("could not lower the output volume");
      }
      // Read after a timeout, not right after the set: judged like a marker.
      if (mine && !stillHeld(b, /** @type {DuckReading} */ (seen), targetRaw)) {
        clearMarker();
        return skip("the volume changed while it was being lowered");
      }
      held = mine
        ? { device: cur.device, prior: cur.raw, target: /** @type {DuckReading} */ (seen).raw }
        : { device: cur.device, prior: cur.raw, target: targetRaw, unconfirmed: true };
      saveMarker(held);
      // The set landed after all: the output IS lowered, so Settings must not
      // lead with the timeout (it is in the log).
      status.state = "lowered";
      status.detail = "";
      status.lastError = "";
      return;
    }
    if (!after) {
      // Nothing was written: the device is gone.
      clearMarker();
      return skip("the output device changed");
    }
    if (after.device !== cur.device) {
      // macOS: the default moved between the read and the readback. If it
      // moved after the set, the lowered device is ours and comes back when
      // it is the default again (the marker stays; the restore finds it
      // "elsewhere"). If it moved before the set, the NEW output took the
      // lowered level, and its own level before was never read, so nothing
      // can put it back safely (writing the old output's level onto, say,
      // headphones could be far too loud). Hold the original either way, and
      // say so: a quieter new output is Earheart's doing, not a fault.
      // The original's level was never read back (a stepped output holds the
      // nearest step): unconfirmed, like the marker already on disk.
      held = { device: cur.device, prior: cur.raw, target: targetRaw, unconfirmed: true };
      status.state = "lowered";
      status.detail = "";
      status.lastError = "";
      status.notice =
        "The output switched while it was being lowered, so the new output may be quieter now. Set its volume back by hand if so.";
      logger.warn?.(`audio ducking: ${status.notice}`);
      return;
    }
    if (!b.matches(after.raw, targetRaw, cur.raw)) {
      // Someone else moved the volume between the set and the readback: it
      // is theirs now, so nothing is held and the restore will not touch it.
      clearMarker();
      return skip("the volume changed while it was being lowered");
    }
    // The readback, not the asked-for level: a device with hardware steps
    // holds the nearest step (#427 M6), and the restore compares exactly.
    held = { device: cur.device, prior: cur.raw, target: after.raw };
    saveMarker(held);
    status.state = "lowered";
    status.detail = "";
    status.lastError = "";
  }

  async function restore() {
    const h = held;
    held = null;
    status.state = "idle";
    try {
      // Only called while something is held (reconcile).
      const result = await settle(/** @type {DuckHeld} */ (h));
      if (result === "elsewhere") {
        logger.info?.("audio ducking: output device switched; the lowered device is restored when it is back");
        // Marker kept; say so now rather than at the next take.
        status.state = "pending";
        status.detail = "the output that was lowered is restored once it is the default again";
        return;
      }
      if (result !== "restored") logger.info?.(`audio ducking: left the volume as is (${result})`);
      clearMarker();
    } catch (err) {
      // Marker kept: the next lowering or launch tries again.
      fail("could not restore the output volume", err);
    }
  }

  async function reconcile() {
    for (;;) {
      if (wanted()) {
        if (held || skipped) return;
        await lower();
      } else {
        skipped = false;
        if (status.state === "skipped") {
          // A restore still waiting for its device stays visible between takes.
          const waiting = backend && !backend.addressable && loadMarker();
          status.state = waiting ? "pending" : "idle";
          if (waiting) status.detail = "the output that was lowered is restored once it is the default again";
        }
        if (!held) return;
        await restore();
      }
    }
  }

  function kick() {
    pending++;
    chain = chain
      .then(reconcile)
      .catch((err) => fail("unexpected", err))
      .finally(() => pending--);
    return chain;
  }

  // Off with nothing left to restore: let a long-lived tool go (Windows).
  function release() {
    if (!wanted() && !held && !config().enabled) backend?.close?.();
  }

  // Have the tool ready before the first take (#369). Off: let it go once
  // whatever is queued has settled.
  function prepare() {
    if (closed) return chain;
    if (!config().enabled) {
      chain = chain.then(release).catch((err) => fail("unexpected", err));
      return chain;
    }
    return pick()
      .then((b) => b?.warm?.())
      .catch((err) =>
        logger.info?.(
          `audio ducking: could not start ${backend?.name || "the volume tool"} ahead of time: ${err?.message || err}`
        )
      );
  }

  return {
    // Synchronous for the caller; returns the settled work for tests.
    /**
     * @param {string} owner
     * @param {boolean} live
     */
    setCapturing(owner, live) {
      if (closed) return chain;
      if (live) owners.add(owner);
      else owners.delete(owner);
      return kick();
    },
    // Settings changed (turned off mid-take restores; on mid-take lowers).
    refresh: () => Promise.all([kick(), prepare()]),
    // Launch: start the tool now, when the feature is on.
    prepare,
    // Launch: settle what a crash or a failed restore left behind.
    recover() {
      pending++;
      chain = chain
        .then(recoverMarker)
        .catch((err) => fail("unexpected", err))
        .finally(() => pending--);
      return chain;
    },
    // Quit: release everything and wait (bounded) for the restore.
    shutdown(timeoutMs = 2000) {
      owners.clear();
      const done = kick().finally(() => backend?.close?.());
      closed = true;
      /** @type {NodeJS.Timeout | undefined} */
      let timer;
      return Promise.race([
        done,
        new Promise((r) => {
          timer = setTimeout(r, timeoutMs);
        }),
      ]).finally(() => clearTimeout(timer));
    },
    // Exit: stop a long-lived tool (the Windows helper) now.
    close: () => backend?.close?.(),
    // Whether quitting now would leave the output lowered.
    holding: () => !closed && (!!held || pending > 0),
    /** @returns {Promise<IpcDuckingStatus>} */
    async getStatus() {
      await pick();
      return { ...status, enabled: config().enabled };
    },
    _state: () => ({ owners: [...owners], held, skipped, closed }),
  };
}

// A JSON file written atomically (util/atomic-write.js), for the restore marker.
/**
 * @param {string} file
 * @param {typeof import("node:fs")} [fs]
 * @returns {DuckStore}
 */
function createFileStore(file, fs = require("node:fs")) {
  const { writeFileAtomic } = require("../util/atomic-write");
  return {
    load() {
      try {
        const data = JSON.parse(fs.readFileSync(file, "utf8"));
        return data && typeof data === "object" ? data : null;
      } catch (err) {
        if (/** @type {NodeJS.ErrnoException} */ (err).code === "ENOENT") return null;
        return null;
      }
    },
    save(entry) {
      writeFileAtomic(file, JSON.stringify(entry), { fs });
    },
    clear() {
      fs.rmSync(file, { force: true });
    },
  };
}

module.exports = { createDucker, createFileStore, MARKER_MAX_AGE_MS, PROBE_RETRY_MS };
