// In-process model management, custom Hugging Face models, and STT/cleanup test IPC handlers.

const { httpFetch } = require("../util/http-fetch");
const { SECRET_SECTIONS } = require("../secret-store");
const { guardIpc } = require("../ipc-guard");
const { enqueueCommit } = require("./commit-queue");
const { serviceOrigin: originOf } = require("../services/service-url");
const { userError } = require("../error-text");
const { t } = require("../i18n");

const FILES_IN_USE_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);

/**
 * A models:* request from a renderer; each handler reads its own fields.
 *
 * @typedef {{kind?: string, modelId?: string, owner?: string, join?: boolean, url?: string, variant?: string}} ModelRequest
 */

/** @param {import("../ipc-guard").IpcDeps} deps */
function createModelsIpc(deps) {
  const {
    ipcMain: rawIpcMain,
    shell,
    settings,
    windows,
    engines,
    route,
    logger,
    listRemoteModels,
    parseRepoInput,
    listGgufQuants,
    listSttVariants,
    buildCleanupModel,
    buildSttModel,
    searchUrl,
    encodeSilenceWav,
    wrap,
    describeFailure,
  } = deps;

  // One model's key in `downloads` and `busyModels` (the renderer's
  // modelDownloadKey uses the same shape).
  const modelKey = (kind, modelId) => `${kind}:${modelId}`;

  // In-flight model downloads, so the UI can cancel them and a removal can wait
  // for them. Keyed by modelKey; each entry is { controller, done }, where
  // `done` settles once the download has stopped writing and reported.
  const downloads = new Map();
  /** @type {(modelId: string) => void} */
  let onCleanupDownloaded = () => {};
  const isDownloading = (kind, modelId) => downloads.has(modelKey(kind, modelId));
  // Models whose files are being deleted or replaced. A download for one of
  // these keys is refused until that finishes, so no new writer can start
  // between stopping the old one and removing its directory.
  const busyModels = new Set();
  // Each model's last failed (not cancelled) download error, until a new
  // transfer starts. models:status reports it, so a window that opened after the
  // models:done broadcast (Settings handed over from the wizard) still learns of
  // the failure.
  const downloadFailures = new Map();

  // Abort a model's in-flight download, if any, and wait until it has stopped
  // writing. Never throws: the download reports its own outcome.
  async function stopDownload(kind, modelId) {
    const entry = downloads.get(modelKey(kind, modelId));
    if (!entry) return;
    entry.controller.abort();
    await entry.done.catch(() => {});
  }

  // Stream one model to disk and report its outcome to every window. Resolves
  // (never rejects) once the transfer has stopped writing, its `downloads` entry
  // is gone and models:done has been broadcast — what a removal waits for.
  async function runDownload(kind, modelId, entry) {
    const { controller } = entry;
    let result;
    try {
      await engines.download(kind, modelId, {
        signal: controller.signal,
        // Broadcast so whichever window is open (wizard and/or Settings) tracks
        // the same download, not just the one that started it.
        onProgress: (p) => {
          entry.progress = { ...p };
          windows.broadcast("models:progress", { kind, modelId, ...p });
        },
      });
      result = { ok: true };
    } catch (err) {
      const aborted = controller.signal.aborted;
      // A cancel is the user's own doing: a fixed word, nothing to explain.
      const error = aborted ? "aborted" : describeFailure(err, `${kind} model ${modelId} download failed`);
      result = { ok: false, cancelled: aborted, error };
    } finally {
      downloads.delete(modelKey(kind, modelId));
    }
    if (!result.ok && !result.cancelled) downloadFailures.set(modelKey(kind, modelId), result.error);
    windows.broadcast("models:done", { kind, modelId, ...result });
    if (result.ok && kind === "cleanup") {
      try {
        onCleanupDownloaded(modelId);
      } catch (err) {
        logger.warn("cleanup readiness notification failed:", err);
      }
    }
    return result;
  }

  // Start (or, with `join: true`, wait for) one model's download through the
  // shared registry, so every window tracks it and Settings can cancel it.
  // Resolves to { ok } or { ok: false, cancelled?, error }; never rejects.
  async function startDownload({ kind, modelId, owner, join } = /** @type {ModelRequest} */ ({})) {
    const key = modelKey(kind, modelId);
    if (downloads.has(key)) {
      // `running` tells the window the transfer is another one's, whatever
      // language the text is in.
      return join === true
        ? downloads.get(key).done
        : { ok: false, running: true, error: t("error.alreadyDownloading") };
    }
    const settle = (result) => {
      windows.broadcast("models:done", { kind, modelId, ...result });
      return result;
    };
    if (busyModels.has(key)) return settle({ ok: false, error: t("error.modelBeingRemoved") });
    let installed;
    try {
      installed = engines.isInstalled(kind, modelId); // throws for a model the registry lacks
    } catch (err) {
      return settle({ ok: false, error: describeFailure(err, `${kind} model ${modelId} download refused`) });
    }
    if (installed) return settle({ ok: true });
    const controller = new AbortController();
    const entry = {
      controller,
      owner: typeof owner === "string" ? owner : null,
      progress: { received: 0 },
      done: null,
    };
    downloadFailures.delete(key);
    downloads.set(key, entry);
    entry.done = runDownload(kind, modelId, entry);
    return entry.done;
  }

  // Run `fn` with the given models marked busy: their downloads are stopped and
  // awaited first, and none can restart until `fn` settles.
  async function withModelsBusy(models, fn) {
    const keys = [...new Set(models.map(({ kind, id }) => modelKey(kind, id)))];
    for (const key of keys) {
      if (busyModels.has(key)) {
        throw userError("MODEL_BUSY", "error.modelBusy");
      }
    }
    keys.forEach((key) => {
      busyModels.add(key);
    });
    try {
      for (const { kind, id } of models) await stopDownload(kind, id);
      return await fn();
    } finally {
      keys.forEach((key) => {
        busyModels.delete(key);
      });
    }
  }

  function deleteErrorMessage(err) {
    if (!FILES_IN_USE_CODES.has(err.code)) return describeFailure(err, "could not change model files");
    logger.warn(`could not delete model files: ${err.message}`);
    return t("error.modelFilesLocked");
  }

  function staleDefinitions(existing, model) {
    if (!existing) return [model];
    if (engines.definitionFingerprint(existing) === engines.definitionFingerprint(model)) return [];
    const stale = existing.kind === model.kind ? [existing] : [existing, model];
    return stale.filter((def) => engines.registry.isPathSegment(def.kind) && engines.registry.isPathSegment(def.id));
  }

  // A Test or model lookup from Settings, which never holds the saved API key
  // (settings:get leaves keys out). A key typed in the form is used as is;
  // with none, main adds the section's saved key, but only for the server it
  // was saved for, so a changed address never receives it. `clearKey` (the
  // form's "remove the saved key") tests without one.
  function withSavedKey(section, cfg) {
    if (!cfg || typeof cfg !== "object") return cfg;
    const { clearKey, section: _section, ...rest } = cfg;
    if (typeof rest.apiKey === "string" && rest.apiKey.trim()) return rest;
    if (clearKey === true) return { ...rest, apiKey: "" };
    const saved = SECRET_SECTIONS.includes(section) ? settings.get()?.[section] : null;
    if (!saved?.apiKey || rest.engine === "builtin") return rest;
    const origin = originOf(rest.baseUrl);
    // No usable address: let the service report it (serviceUrl), keyless.
    if (!origin) return rest;
    if (origin === originOf(saved.baseUrl)) return { ...rest, apiKey: saved.apiKey };
    throw userError("SAVED_KEY_ELSEWHERE", "error.savedKeyElsewhere");
  }

  function register({ onCleanupDownloaded: completed = () => {} } = {}) {
    onCleanupDownloaded = completed;
    const ipcMain = guardIpc(rawIpcMain);

    // Round-trip a short silent WAV through the configured STT service (or the
    // in-process engine) to verify it actually works.
    ipcMain.handle(
      "stt:test",
      wrap(async (_event, cfg) => {
        const wav = encodeSilenceWav(0.5);
        await route.transcribe(wav, withSavedKey("stt", cfg));
        return { ok: true };
      })
    );

    // List the models an external OpenAI-compatible service offers, so the
    // settings UI can present them as a pick-list instead of a free-text field.
    ipcMain.handle(
      "models:list-remote",
      wrap(async (_event, cfg) => {
        const models = await listRemoteModels(withSavedKey(cfg?.section, cfg || {}));
        return { ok: true, models };
      })
    );

    const hfDiscover = { cleanup: listGgufQuants, stt: listSttVariants };
    const hfBuild = { cleanup: buildCleanupModel, stt: buildSttModel };

    ipcMain.handle(
      "models:hf-variants",
      wrap(async (_event, { kind, url } = /** @type {ModelRequest} */ ({})) => {
        if (!Object.hasOwn(hfDiscover, kind))
          return { ok: false, error: t("error.unknownModelKind", { kind: String(kind) }) };
        const result = await hfDiscover[kind](parseRepoInput(url), httpFetch);
        return { ok: true, ...result };
      })
    );

    ipcMain.handle(
      "models:browse-hf",
      wrap(async (_event, { kind } = /** @type {ModelRequest} */ ({})) => {
        await shell.openExternal(searchUrl(kind));
        return { ok: true };
      })
    );

    ipcMain.handle(
      "models:add-custom",
      wrap(async (_event, { kind, url, variant } = /** @type {ModelRequest} */ ({})) => {
        if (!Object.hasOwn(hfDiscover, kind))
          return { ok: false, error: t("error.unknownModelKind", { kind: String(kind) }) };
        const listing = await hfDiscover[kind](parseRepoInput(url), httpFetch);
        const chosen =
          listing.variants.find((v) => v.label === variant) ||
          listing.variants.find((v) => v.label === listing.recommended);
        if (!chosen) return { ok: false, error: t("error.versionGone") };
        const model = hfBuild[kind](listing.repo, chosen);
        const existing = (settings.get().customModels || []).find((m) => m.id === model.id);
        const stale = staleDefinitions(existing, model);
        const customModels = await withModelsBusy(stale, async () => {
          for (const def of stale) await engines.removeFiles(def);
          // Only the write waits its turn among the commits (enqueueCommit).
          return enqueueCommit(() => {
            const cfg = settings.get();
            const next = [...(cfg.customModels || []).filter((m) => m.id !== model.id), model];
            settings.save({ ...cfg, customModels: next });
            return next;
          });
        });
        return { ok: true, modelId: model.id, customModels };
      }, deleteErrorMessage)
    );

    ipcMain.handle(
      "models:remove-custom",
      wrap(async (_event, { modelId } = /** @type {ModelRequest} */ ({})) => {
        const entry = (settings.get().customModels || []).find((m) => m.id === modelId);
        const kind = entry && entry.kind === "stt" ? "stt" : "cleanup";
        return await withModelsBusy([{ kind, id: modelId }], async () => {
          if (engines.registry.getModel(kind, modelId)) await engines.remove(kind, modelId);
          // Only the write waits its turn among the commits (enqueueCommit).
          return enqueueCommit(() => {
            const cfg = settings.get();
            const customModels = (cfg.customModels || []).filter((m) => m.id !== modelId);
            const defaults = {
              stt: engines.registry.DEFAULT_STT_MODEL,
              cleanup: engines.registry.DEFAULT_CLEANUP_MODEL,
            };
            const kindCfg =
              cfg[kind].builtin.model === modelId
                ? { ...cfg[kind], builtin: { ...cfg[kind].builtin, model: defaults[kind] } }
                : cfg[kind];
            settings.save({ ...cfg, [kind]: kindCfg, customModels });
            return { ok: true, customModels, kind, model: kindCfg.builtin.model };
          });
        });
      }, deleteErrorMessage)
    );

    ipcMain.handle(
      "cleanup:test",
      wrap(async (_event, cfg) => {
        const sample = "um so this is uh a test of the cleanup service";
        const result = await route.clean(sample, withSavedKey("cleanup", cfg), undefined, {
          maxRecordingSeconds: settings.get().audio?.maxRecordingSeconds,
        });
        return { ok: true, sample: result.slice(0, 200) };
      })
    );

    ipcMain.handle("models:status", () => {
      const describe = (kind) =>
        engines.registry.listModels(kind).map((m) => ({
          id: m.id,
          kind: m.kind,
          label: m.label,
          note: m.note,
          custom: !!m.custom,
          installed: engines.isInstalled(kind, m.id),
          bytes:
            Array.isArray(m.files) && m.files.length && m.files.every((f) => Number.isFinite(f.bytes) && f.bytes > 0)
              ? engines.registry.totalBytes(m)
              : null,
          ...(downloads.has(modelKey(kind, m.id))
            ? { download: { ...downloads.get(modelKey(kind, m.id)).progress } }
            : {}),
          ...(downloadFailures.has(modelKey(kind, m.id)) ? { error: downloadFailures.get(modelKey(kind, m.id)) } : {}),
        }));
      return { stt: describe("stt"), cleanup: describe("cleanup") };
    });

    ipcMain.handle("models:download", (_event, request) => startDownload(request));

    ipcMain.handle(
      "models:cancel",
      (_event, { kind, modelId, owner } = /** @type {IpcInvokeContract["models:cancel"]["payload"]} */ ({})) => {
        const entry = downloads.get(modelKey(kind, modelId));
        if (entry && (owner === undefined || owner === entry.owner)) entry.controller.abort();
        return { ok: true };
      }
    );

    ipcMain.handle(
      "models:remove",
      wrap(async (_event, { kind, modelId } = /** @type {ModelRequest} */ ({})) => {
        await withModelsBusy([{ kind, id: modelId }], () => engines.remove(kind, modelId));
        return { ok: true };
      }, deleteErrorMessage)
    );
  }

  return { register, isDownloading, startDownload };
}

module.exports = { createModelsIpc };
