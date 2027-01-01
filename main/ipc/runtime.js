// Runtime memory/GPU metrics, idle model unloading, and self-updater IPC handlers.

const { guardIpc } = require("../ipc-guard");

/**
 * @param {import("../ipc-guard").IpcDeps} deps
 * @param {{canUnloadModels?: () => boolean}} hooks canUnloadModels: no dictation is running
 */
function registerRuntimeIpc(deps, hooks) {
  const { ipcMain: rawIpcMain, app, engines, updates, logger } = deps;
  const ipcMain = guardIpc(rawIpcMain);
  const { canUnloadModels = () => true } = hooks;

  /** @param {number | null | undefined} size */
  const positiveKiB = (size) => (typeof size === "number" && Number.isFinite(size) && size > 0 ? size : null);

  ipcMain.handle("usage:runtime", async () => {
    // Electron reports working set in KiB for each process, including the
    // utility processes that hold the models. Shared pages can count twice.
    /** @type {number | null} */
    let memoryKiB = null;
    const pids = engines.workerPids();
    /** @type {{stt: number | null, cleanup: number | null}} */
    const workerKiB = { stt: null, cleanup: null };
    try {
      const metrics = app.getAppMetrics();
      const sizes = metrics.map((metric) => positiveKiB(metric.memory?.workingSetSize));
      if (sizes.length && sizes.every((size) => size !== null)) {
        memoryKiB = sizes.reduce((sum, size) => sum + size, 0);
      }
      for (const kind of /** @type {const} */ (["stt", "cleanup"])) {
        const size = pids[kind] && metrics.find((metric) => metric.pid === pids[kind])?.memory?.workingSetSize;
        workerKiB[kind] = positiveKiB(size);
      }
    } catch (err) {
      logger.warn("app memory metrics unavailable:", /** @type {Error} */ (err).message);
    }
    const models = engines.loadedModels();
    const placement = models.cleanup ? await engines.cleanupPlacement().catch(() => null) : null;
    return {
      memoryKiB,
      ...models,
      // RAM held by the worker process of each model (null when not running).
      sttMemoryKiB: models.stt ? workerKiB.stt : null,
      cleanupMemoryKiB: models.cleanup ? workerKiB.cleanup : null,
      // Speech always runs on the CPU; cleanup reports what llama.cpp chose.
      cleanupPlacement: placement && {
        backend: placement.backend,
        gpuLayers: placement.gpuLayers,
        totalLayers: placement.totalLayers,
        modelBytes: placement.modelBytes,
      },
      gpu: placement?.vram || null,
    };
  });

  // Unload both local models now: exits their worker processes, the only way
  // their memory goes back to the OS (engines.unloadIdle).
  ipcMain.handle("usage:unload-models", () => {
    if (!canUnloadModels()) return { ok: false, reason: "dictating" };
    return engines.unloadIdle() ? { ok: true } : { ok: false, reason: "busy" };
  });

  ipcMain.handle("updates:get", () => updates.getState());
  ipcMain.handle("updates:check", async () => {
    await updates.check({ manual: true });
    return updates.getState();
  });
  // Fire-and-forget: progress and outcome arrive via the updates:state
  // broadcast, mirroring how model downloads report through models:progress.
  ipcMain.handle("updates:apply", () => {
    updates.startUpdate();
    return { ok: true };
  });
  ipcMain.handle("updates:install", () => {
    updates.installNow();
    return { ok: true };
  });
  ipcMain.handle("updates:cancel", () => {
    updates.cancel();
    return { ok: true };
  });
  ipcMain.handle("updates:skip", () => {
    updates.skipVersion();
    return { ok: true };
  });
  // The overlay prompt's two other exits: "Later" (this run only) and
  // "Don't remind me" (never again — see settings.updates.remind).
  ipcMain.handle("updates:dismiss", () => {
    updates.dismissPrompt();
    return { ok: true };
  });
  ipcMain.handle("updates:remind-off", () => {
    updates.stopReminding();
    return { ok: true };
  });
}

module.exports = { registerRuntimeIpc };
