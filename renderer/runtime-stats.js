// Sample only while the resource figures are on screen. Closing Settings or
// scrolling away leaves the tray app with no background monitoring work.
(() => {
  // The ids below are in settings.html, which loads this script.
  const card = /** @type {HTMLElement} */ (document.getElementById("runtime-card"));
  const unloadButton = /** @type {HTMLButtonElement} */ (document.getElementById("runtime-unload"));
  const unloadStatus = /** @type {HTMLElement} */ (document.getElementById("runtime-unload-status"));
  /** @type {ReturnType<typeof setInterval> | null} */
  let interval = null;
  let inView = false;
  let revision = 0;
  let unloading = false;
  let anyLoaded = false;

  // IpcRuntimeStats.cleanupPlacement, read with its unknown (null) layer counts
  // as numbers: null compares false, which is the "no figure" wording.
  /** @typedef {{ backend: string | null, gpuLayers: number, totalLayers: number }} RuntimePlacement */

  /** @type {Record<string, string>} */
  const BACKENDS = { cuda: "CUDA", vulkan: "Vulkan", metal: "Metal" };

  /** @param {number} bytes */
  function formatBytes(bytes) {
    const gib = bytes >= 1024 ** 3;
    const value = bytes / (gib ? 1024 ** 3 : 1024 ** 2);
    return value.toLocaleString(i18n.locale, { maximumFractionDigits: gib ? 2 : 0 }) + (gib ? " GiB" : " MiB");
  }

  /**
   * @param {string} id one of the runtime figures, each with its `${id}-detail` node
   * @param {string} text
   * @param {string} [detail]
   */
  function show(id, text, detail) {
    const main = /** @type {HTMLElement} */ (document.getElementById(id));
    main.textContent = text;
    main.title = text;
    const node = /** @type {HTMLElement} */ (document.getElementById(`${id}-detail`));
    node.textContent = detail || "";
    node.hidden = !detail;
  }

  // Speech always runs on the CPU, so its weights sit in its worker's RAM.
  /** @param {IpcRuntimeStats} stats */
  function sttDetail(stats) {
    if (!stats.stt) return "";
    // null (not measured) compares false, the "no size" wording.
    const kib = /** @type {number} */ (stats.sttMemoryKiB);
    return kib > 0 ? i18n.t("runtime.inRam", { size: formatBytes(kib * 1024) }) : i18n.t("runtime.inRamNoSize");
  }

  // Layers offloaded against the model's total is what says VRAM or RAM:
  // llama.cpp quietly falls back to the CPU when the GPU can't fit it.
  /** @param {IpcRuntimeStats} stats */
  function cleanupDetail(stats) {
    if (!stats.cleanup) return "";
    // null (not measured) compares false, the "no size" / "no total" wording.
    const kib = /** @type {number} */ (stats.cleanupMemoryKiB);
    const place = /** @type {RuntimePlacement | null} */ (stats.cleanupPlacement);
    if (place?.backend && place.gpuLayers > 0) {
      const params = {
        backend: BACKENDS[place.backend] || place.backend,
        layers: place.gpuLayers,
        total: place.totalLayers,
      };
      if (!(place.totalLayers > 0)) return i18n.t("runtime.onGpuNoTotal", params);
      return i18n.t(place.gpuLayers >= place.totalLayers ? "runtime.onGpu" : "runtime.onGpuPartly", params);
    }
    if (place)
      return kib > 0 ? i18n.t("runtime.inRam", { size: formatBytes(kib * 1024) }) : i18n.t("runtime.inRamNoSize");
    return kib > 0 ? i18n.t("runtime.workerRam", { size: formatBytes(kib * 1024) }) : "";
  }

  /**
   * @param {IpcRuntimeStats} stats
   * @returns {[string, string]}
   */
  function gpuFigures(stats) {
    const gpu = stats.gpu;
    if (gpu && gpu.total > 0) {
      return [
        i18n.t("runtime.gpuUsed", { used: formatBytes(gpu.used), total: formatBytes(gpu.total) }),
        i18n.t(gpu.unified ? "runtime.gpuUnified" : "runtime.gpuWholeDevice"),
      ];
    }
    // A cleanup model that answered without a GPU backend is on the CPU.
    if (stats.cleanupPlacement && !stats.cleanupPlacement.backend) return [i18n.t("runtime.noGpu"), ""];
    return ["—", i18n.t("runtime.gpuUnknown")];
  }

  function syncUnload() {
    unloadButton.disabled = unloading || !anyLoaded;
  }

  async function refresh() {
    const ticket = ++revision;
    const stats = await earheart.invoke("usage:runtime").catch(() => null);
    if (ticket !== revision) return;
    const unavailable = i18n.t("runtime.unavailable");
    // null or undefined (no figure, no reply) compares false: "unavailable".
    const kib = /** @type {number} */ (stats?.memoryKiB);
    /** @type {HTMLElement} */ (document.getElementById("runtime-memory")).textContent =
      kib > 0 ? formatBytes(kib * 1024) : unavailable;
    if (!stats) {
      show("runtime-stt", unavailable);
      show("runtime-cleanup", unavailable);
      show("runtime-gpu", unavailable);
    } else {
      show("runtime-stt", stats.stt || i18n.t("runtime.none"), sttDetail(stats));
      show("runtime-cleanup", stats.cleanup || i18n.t("runtime.none"), cleanupDetail(stats));
      show("runtime-gpu", ...gpuFigures(stats));
    }
    anyLoaded = !!(stats && (stats.stt || stats.cleanup));
    syncUnload();
  }

  unloadButton.addEventListener("click", async () => {
    unloading = true;
    syncUnload();
    unloadStatus.textContent = i18n.t("runtime.unloading");
    unloadStatus.hidden = false;
    const result = await earheart.invoke("usage:unload-models").catch(() => null);
    unloadStatus.textContent = i18n.t(
      result?.ok
        ? "runtime.unloaded"
        : result?.reason === "dictating"
          ? "runtime.unloadDictating"
          : result?.reason === "busy"
            ? "runtime.unloadBusy"
            : "runtime.unloadFailed"
    );
    unloading = false;
    await refresh();
  });

  function sync() {
    if (inView && !document.hidden) {
      if (interval !== null) return;
      refresh();
      interval = setInterval(refresh, 5000);
    } else {
      // clearInterval(null) is a no-op, as when nothing was running.
      clearInterval(/** @type {ReturnType<typeof setInterval> | undefined} */ (interval));
      interval = null;
      revision++;
    }
  }

  new IntersectionObserver(([entry]) => {
    inView = entry.isIntersecting;
    sync();
  }).observe(card);
  document.addEventListener("visibilitychange", sync);
  i18n.onChange(() => {
    if (interval !== null) refresh();
  });
})();
