// Parent side of an engine worker. Each host owns one utilityProcess, lazily
// forks it, routes request/reply messages by id, and restarts the worker if it
// dies. All of the Electron-specific plumbing lives here so the rest of the app
// talks to plain async functions.
//
// `createHost({ serviceName })` returns an independent host instance. The app
// runs two of them — one for STT, one for cleanup — so a long inference or a
// native crash in one engine never blocks or takes down the other. They share
// the same engine-worker.js code; each instance is only ever sent the request
// types for its engine.

const path = require("node:path");
const logger = require("../util/logger");
const { emit } = require("../util/emit");

// Default silence deadline: a request is rejected after this long with no
// reply, no progress AND no heartbeat. Interim messages re-arm it (see
// request()), so this bounds a wedged worker, not a slow-but-progressing one.
// Missing it is treated as a wedge: the worker is retired, so a silent phase
// that runs past it also fails the worker's other requests (they fall back as
// ENGINE_EXITED). A synchronous native call (an STT decode, a recognizer
// load) blocks the worker's heartbeat too, so those must still fit under it.
const DEFAULT_REQUEST_TIMEOUT_MS = 180000;
// The worker sends { id, heartbeat: true } while a request is pending (queued
// behind another, a cold model load, a long prompt evaluation: phases with no
// progress to report). A heartbeat proves the worker's event loop runs, not
// that its native work does — a wedged llama.cpp call keeps the loop free —
// so heartbeats alone keep a request open only this long after it started or
// last made real progress. Generous: a 16k-token prefill of a large model on
// a slow CPU, behind a cold load, has to fit. A caller that knows its request
// passes its own (`heartbeatCeilingMs`; a cleanup's scales with its input,
// clean-budget.js cleanWaitBudgetMs). Either way a request kept open by
// heartbeats alone ends at most its ceiling + timeoutMs after its start or
// last progress, and that ENGINE_TIMEOUT carries `outlivedBudget`, so
// util/retry.js doesn't wait the whole budget out a second time.
const HEARTBEAT_CEILING_MS = 20 * 60 * 1000;
// Longest stop() waits for a killed worker's exit before resolving anyway.
const STOP_WAIT_MS = 5000;
// A status read (peek) that a worker doesn't answer this fast reads as null.
const PEEK_TIMEOUT_MS = 1000;

// Deadline for the "loadcheck" request (scripts/engine-smoke.js and the
// packaged app's --engine-check). On Apple Silicon it initializes the Metal
// backend, and llama.cpp v0.5.0 compiles all its embedded Metal shader
// libraries then: 34.9 s on the macos-latest runner's paravirtual GPU, 33.7 s
// of it compiling (CI run 36778391767). 120 s leaves ~3.4x headroom.
const LOADCHECK_TIMEOUT_MS = 120000;

// Failures that mean the worker itself is gone or wedged — as opposed to an
// error the worker replied with. Callers branch on these codes (the final
// transcription retries a piece on a fresh worker), never on message text.
/**
 * @param {string} message
 * @param {string} code
 * @param {{ exitCode?: number, outlivedBudget?: boolean }} [extra]
 */
function engineError(message, code, extra) {
  return Object.assign(new Error(message), { code }, extra);
}

// The error a worker reported, rebuilt with the `code` and `name` it sent
// (engine-worker.js reply); anything that isn't a string is left out. Of its
// `params`, only finite numbers are kept (the numbers a coded error shows).
/** @param {{ error?: string, code?: unknown, name?: unknown, params?: unknown }} msg */
function workerError(msg) {
  /** @type {Error & { code?: string, params?: Record<string, number> }} */
  const err = new Error(msg.error || "engine error");
  if (typeof msg.code === "string") err.code = msg.code;
  if (typeof msg.name === "string") err.name = msg.name;
  if (msg.params && typeof msg.params === "object") {
    const params = Object.entries(msg.params).filter(
      ([, value]) => typeof value === "number" && Number.isFinite(value)
    );
    if (params.length) err.params = Object.fromEntries(params);
  }
  return err;
}

// How much of the worker's stderr to keep for the exit log. Native runtimes
// print their last words there (llama.cpp and ONNX Runtime errors), and a
// packaged app has no console to read them from.
const STDERR_TAIL_BYTES = 4096;

// A native crash on Windows exits with an NTSTATUS value (0xC0000005 is an
// access violation), which reads as a meaningless 3221225477 in decimal.
/** @param {number} code */
function hexExitCode(code) {
  return Number.isInteger(code) ? `0x${(code >>> 0).toString(16).toUpperCase()}` : undefined;
}

// `describe` is an optional callback returning a small, payload-free object
// (which model the engine had loaded) that is added to the exit log. It runs
// when the worker dies, so it must not throw or touch the worker.
/** @param {{ serviceName?: string, describe?: () => object }} [opts] */
function createHost({ serviceName = "earheart-engines", describe } = {}) {
  /** @type {import("electron").UtilityProcess | null} */
  let child = null;
  /** @type {string | null} */
  let loadedModel = null;
  let startedAt = 0;
  // The most recent request, kept for the exit log only: a worker that dies
  // between requests is usually dying from the last one it ran.
  /** @type {{ type: string, at: number } | null} */
  let lastRequest = null;
  let stderrTail = "";
  let nextId = 1;
  /**
   * @type {Map<number, {
   *   type: string,
   *   onProgress?: (progress: number) => void,
   *   progressed: () => void,
   *   keepAlive: () => void,
   *   resolve: (value: unknown) => void,
   *   reject: (err: unknown) => void,
   * }>}
   */
  const pending = new Map();
  // Status reads in flight (peek): id -> settle(result | null). Kept apart
  // from `pending` so they never make the worker look busy or time it out.
  /** @type {Map<number, (result: unknown) => void>} */
  const peeks = new Map();
  // Notified whenever the worker process goes away, so callers can drop any
  // state they were caching about what the (now gone) worker had loaded.
  /** @type {Set<() => void>} */
  const exitListeners = new Set();

  /** @param {() => void} fn */
  function onExit(fn) {
    exitListeners.add(fn);
  }

  // Drop every in-flight request and tell callers the worker is gone. Called
  // both from the child's own "exit" event and synchronously from stop(), so a
  // deliberate kill resets our state immediately rather than one tick later —
  // by which time a new request may already have forked a successor.
  // `exitCode` is the process's own (undefined for a deliberate stop()): the
  // only trace a native abort leaves, so it rides along on the error.
  /** @param {number} [exitCode] */
  function handleGone(exitCode) {
    loadedModel = null;
    // Fail anything still in flight so callers fall back instead of hanging.
    for (const entry of pending.values()) {
      entry.reject(engineError("engine process exited", "ENGINE_EXITED", { exitCode }));
    }
    pending.clear();
    for (const settle of peeks.values()) settle(null);
    peeks.clear();
    // A fresh worker has nothing loaded; let callers reset their caches so the
    // next request re-loads the model instead of assuming it is still resident.
    emit(exitListeners, [], logger, "engine exit");
  }

  function spawn() {
    if (child) return child;
    // Required lazily so this module can be loaded in non-Electron unit tests.
    const { utilityProcess } = require("electron");
    // Bound to `proc`, not to `child`: stop() (idle eviction) can retire this
    // worker and a new request can fork its successor before this one's async
    // "exit" lands. Every handler below checks it is still the current worker,
    // so a dying process can never clear the successor's state.
    const proc = utilityProcess.fork(path.join(__dirname, "engine-worker.js"), [], {
      serviceName,
      stdio: "pipe",
    });
    child = proc;
    startedAt = Date.now();
    stderrTail = "";
    // Piped rather than inherited so the tail can be logged on a crash. Both
    // streams are still forwarded, so `npm start` shows the same output, and
    // both must be drained or a chatty worker would block on a full pipe.
    proc.stdout?.on("data", (chunk) => process.stdout.write(chunk));
    proc.stderr?.on("data", (chunk) => {
      process.stderr.write(chunk);
      if (child === proc) stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_BYTES);
    });
    proc.on("message", (msg) => {
      // An error that escaped the worker, sent just before it exits (the
      // worker has no file logger of its own). Log it even from a superseded
      // worker: it is the only record of why that process died.
      if (msg?.fatal) {
        logger.error(
          "engine worker fatal error:",
          {
            serviceName,
            kind: msg.fatal.kind,
            message: msg.fatal.message,
          },
          msg.fatal.stack || ""
        );
        return;
      }
      if (child !== proc) return; // superseded worker: ignore its late messages
      if (msg && (msg.loadedModel === null || typeof msg.loadedModel === "string")) {
        loadedModel = msg.loadedModel;
        return;
      }
      const peek = msg && peeks.get(msg.id);
      if (peek) {
        peeks.delete(msg.id);
        peek(msg.ok ? msg.result : null);
        return;
      }
      const entry = msg && pending.get(msg.id);
      if (!entry) return; // late progress/reply for a finished request: drop
      if (msg.heartbeat !== undefined) {
        // Alive but nothing to report: re-arm the deadline (within the
        // heartbeat ceiling), never the caller's progress.
        if (msg.heartbeat === true) entry.keepAlive();
        return;
      }
      if (msg.progress !== undefined) {
        // Interim progress: the request is still in flight. The protocol
        // promises a finite number; anything else is dropped like an unknown
        // id — a malformed message must not extend the deadline or reach the
        // caller. Valid progress proves the worker is alive, so push the
        // inactivity deadline out.
        if (!Number.isFinite(msg.progress)) return;
        entry.progressed();
        if (entry.onProgress) entry.onProgress(msg.progress);
        return;
      }
      pending.delete(msg.id);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(workerError(msg));
    });
    proc.on("exit", (code) => {
      if (child !== proc) return; // stop() already handled this one
      let context;
      try {
        context = describe?.();
      } catch {
        // diagnostics only; never let them mask the exit
      }
      logger.error("engine worker exited:", {
        serviceName,
        exitCode: code,
        exitCodeHex: hexExitCode(code),
        uptimeMs: Date.now() - startedAt,
        lastRequest: lastRequest && { type: lastRequest.type, ageMs: Date.now() - lastRequest.at },
        requests: [...pending.values()].map((entry) => entry.type),
        stderrTail: stderrTail.trim() || undefined,
        ...context,
      });
      child = null;
      handleGone(code);
    });
    return proc;
  }

  /**
   * Send a request to the worker and await its reply. Message payloads are
   * structured-cloned across the process boundary; Electron's utilityProcess
   * has no transfer list for plain buffers (only MessagePortMain), so callers
   * pass any binary data as ordinary fields.
   *
   * The worker may post interim `{ id, progress }` messages before its reply;
   * they invoke `onProgress` without settling the promise, and each one resets
   * the timeout — the ceiling bounds *silence*, not total duration, so a slow
   * but visibly progressing inference is never cut off. A request that misses
   * it rejects with ENGINE_TIMEOUT and retires the worker: its other requests
   * reject with ENGINE_EXITED, and the next request forks a fresh one.
   *
   * `{ id, heartbeat: true }` messages re-arm the timeout too, but only within
   * `heartbeatCeilingMs` of the request's start or its last progress, and
   * never reach `onProgress`.
   * @param {string} type
   * @param {object} [args]
   * @param {{timeoutMs?: number, heartbeatCeilingMs?: number, onProgress?: (progress: number) => void}} [opts]
   * @returns {Promise<any>} the worker's reply, an unvalidated IPC payload
   */
  function request(type, args = {}, opts = {}) {
    const { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, heartbeatCeilingMs = HEARTBEAT_CEILING_MS, onProgress } = opts;
    const child = spawn();
    const id = nextId++;
    lastRequest = { type, at: Date.now() };
    return new Promise((resolve, reject) => {
      // null until arm() runs below; clearTimeout(null) is a no-op.
      /** @type {NodeJS.Timeout | undefined} */
      let timer = /** @type {any} */ (null);
      // Set once a heartbeat arrives past the ceiling: the worker was alive
      // and silent for the request's whole budget (see retry.js).
      let outlivedBudget = false;
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (pending.has(id)) {
            logger.warn("engine worker timed out:", { serviceName, type, timeoutMs, outlivedBudget });
            pending.delete(id);
            const extra = outlivedBudget ? { outlivedBudget } : undefined;
            reject(engineError(`engine request '${type}' timed out`, "ENGINE_TIMEOUT", extra));
            // Silence this long means the worker is wedged (a native call that
            // never returns), and every later request would queue behind it.
            // Retire it: its other requests fail as ENGINE_EXITED so their
            // callers fall back, and the next request forks a fresh worker.
            // This request was removed above, so it keeps ENGINE_TIMEOUT.
            stop();
          }
        }, timeoutMs);
      };
      arm();
      let progressAt = Date.now();
      pending.set(id, {
        type,
        onProgress,
        progressed: () => {
          progressAt = Date.now();
          outlivedBudget = false;
          arm();
        },
        keepAlive: () => {
          if (Date.now() - progressAt < heartbeatCeilingMs) arm();
          else outlivedBudget = true;
        },
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      try {
        child.postMessage({ id, type, ...args });
      } catch (err) {
        // A synchronous throw (an uncloneable argument, a torn-down child)
        // must not leave the entry behind: it would keep busy() true and its
        // timer would later stop() whichever worker is current by then.
        pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  /**
   * Ask a running worker a read-only question (Settings statistics). Unlike
   * request() it never forks a worker, never counts as busy, and a slow or
   * failed answer resolves null instead of retiring the worker.
   * @param {string} type
   * @param {object} [args]
   * @returns {Promise<any|null>}
   */
  function peek(type, args = {}, timeoutMs = PEEK_TIMEOUT_MS) {
    if (!child) return Promise.resolve(null);
    const id = nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        peeks.delete(id);
        resolve(null);
      }, timeoutMs);
      peeks.set(id, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
      try {
        // Runs synchronously in the executor, right after the `!child` check.
        /** @type {import("electron").UtilityProcess} */ (child).postMessage({ id, type, ...args });
      } catch {
        peeks.delete(id);
        clearTimeout(timer);
        resolve(null);
      }
    });
  }

  /** True while any request is in flight, i.e. the worker must not be killed. */
  function busy() {
    return pending.size > 0;
  }

  // Kill the worker process. This is how memory actually goes back to the OS —
  // the engines' native allocators hold on to their pages for the life of the
  // process (see unloadIdle in ../index.js) — so it is used for idle eviction,
  // not just for quitting. The next request() forks a fresh worker.
  //
  // Resolves once the process has really exited (or after STOP_WAIT_MS), for a
  // caller that must not race its open files — deleting a model on Windows.
  // Everyone else can ignore the promise: the host's state is reset at once.
  function stop() {
    if (!child) return Promise.resolve();
    const proc = child;
    child = null; // any request from here on forks a successor
    const exited = new Promise(
      /** @param {(value?: void) => void} resolve */ (resolve) => {
        const timer = setTimeout(resolve, STOP_WAIT_MS);
        if (typeof timer.unref === "function") timer.unref();
        proc.on("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      }
    );
    try {
      proc.kill();
    } catch {
      // already gone
    }
    handleGone(); // now, so the async "exit" can't land on the successor
    return exited;
  }

  return {
    request,
    peek,
    stop,
    busy,
    onExit,
    getLoadedModel: () => loadedModel,
    // The worker's OS pid, to find its memory in app.getAppMetrics().
    getPid: () => child?.pid ?? null,
  };
}

module.exports = { createHost, LOADCHECK_TIMEOUT_MS };
