// Whether built-in cleanup can run, what the user is told about it, and the
// warm-ups that hide its load time. Known missing optional files bypass
// cleanup, including after restart; real engine failures still use the retry
// and raw-transcript fallback (process-take.js).

const { Notification } = require("electron");
const windows = require("../windows");
const settings = require("../settings");
const engines = require("../engines");
const logger = require("../util/logger");
const { t } = require("../i18n");
const { createNotifier } = require("../setup-notices");
const { isCancelled } = require("../util/cancelled");

// The builtin cleanup context is sized from Max dictation length, which the
// engines facade doesn't read itself (#204). Every cleanup call passes this,
// read at call time — the moment the facade used to read it.
// test/cleanup-limits-contract.test.js checks that no call site drops it.
function cleanupLimits() {
  return { maxRecordingSeconds: settings.peek().audio?.maxRecordingSeconds };
}

/**
 * A built-in cleanup model that is not on disk (engines getModelReadiness).
 * @typedef {{ ok: false, reason: "missing", modelId: string, label: string }} MissingCleanup
 */

/**
 * @param {IpcServiceConfig} cfg the cleanup settings
 * @returns {{ ok: true, reason?: undefined, modelId?: undefined, label?: undefined } | MissingCleanup}
 */
function cleanupAvailability(cfg) {
  const readiness = engines.getCleanupReadiness(cfg);
  return readiness.reason === "missing" ? /** @type {MissingCleanup} */ (readiness) : { ok: true };
}

// `isIdle()`: no dictation is live, so a background warm-up may use the worker.
/**
 * @param {{
 *   session: { isCurrent: (sid: number) => boolean, phase: () => string },
 *   isIdle: () => boolean,
 * }} deps
 */
function createCleanupReadiness({ session, isIdle }) {
  let missingCleanupNotified = false;
  const completedCleanup = new Set();
  const announcedCleanup = new Set();
  const primedCleanup = new Set();
  /** @type {object | false} the token of the warm-up in flight */
  let backgroundPrime = false;
  const cleanupNotifier = createNotifier({
    Notification,
    logger,
    settingsWhenUnsupported: false,
    openSettings: () => windows.openSettings({ section: "cleanup", model: true }),
  });

  /** @param {{ modelId?: string, label?: string }} readiness */
  function missingNotice(readiness) {
    if (missingCleanupNotified) return;
    missingCleanupNotified = true;
    cleanupNotifier.show({
      title: t("pipeline.cleanupMissing.title"),
      body: t("pipeline.cleanupMissing.body", { model: readiness.label || readiness.modelId }),
    });
  }

  // A cleanup model finished downloading: say so once, and warm it up in the
  // background as soon as nothing is dictating.
  function reconcile() {
    const cfg = settings.peek().cleanup;
    const id = cfg?.builtin?.model;
    if (!cfg?.enabled || cfg.engine !== "builtin" || !completedCleanup.has(id) || !cleanupAvailability(cfg).ok) return;
    if (!announcedCleanup.has(id)) {
      announcedCleanup.add(id);
      cleanupNotifier.show({ title: t("pipeline.cleanupReady.title"), body: t("pipeline.cleanupReady.body") });
    }
    if (!isIdle()) return;
    completedCleanup.delete(id);
    if (primedCleanup.has(id)) return;
    primedCleanup.add(id);
    const prime = {};
    backgroundPrime = prime;
    engines
      .primeCleanup(cfg, "", cleanupLimits())
      .catch((err) => {
        if (!isCancelled(err)) logger.warn("cleanup warm-up failed:", { model: id }, err);
      })
      .finally(() => {
        if (backgroundPrime === prime) backgroundPrime = false;
      });
  }

  /** @param {string} id the cleanup model's */
  function onDownloaded(id) {
    completedCleanup.add(id);
    reconcile();
  }

  // A dictation wins the cleanup worker over a background warm-up.
  function cancelBackgroundPrime() {
    if (!backgroundPrime) return;
    engines.cancelClean();
    backgroundPrime = false;
  }

  // Priming is best-effort, but a failed model startup must leave a diagnostic.
  // Cancellation while stopping a recording is expected and stays quiet.
  /**
   * @param {IpcServiceConfig} cfg the take's cleanup settings
   * @param {number} sid
   * @param {string} [prefix] the committed transcript so far
   */
  function primeLogged(cfg, sid, prefix) {
    engines.primeCleanup(cfg, prefix, cleanupLimits()).catch((err) => {
      if (!session.isCurrent(sid) || session.phase() === "idle" || isCancelled(err)) return;
      logger.warn("cleanup warm-up failed:", { model: cfg.builtin?.model }, err);
    });
  }

  return { missingNotice, reconcile, onDownloaded, cancelBackgroundPrime, primeLogged };
}

module.exports = { createCleanupReadiness, cleanupAvailability, cleanupLimits };
