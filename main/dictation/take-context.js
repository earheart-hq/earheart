// Destination-aware formatting (#336). Each take decides its formatting style
// once, from the destination seen as recording starts and the rules as they
// were then, and keeps it: live preview, the final pass and priming read that
// frozen decision, never the live settings or the current focus. (Engine and
// model settings still follow the live settings, as they always did.)

const windows = require("../windows");
const logger = require("../util/logger");
const { createContextDetector } = require("../context-detector");
const { resolveFormatting, freezeFormatting, formattingStyleById } = require("../formatting-profiles");

/** @typedef {ReturnType<typeof freezeFormatting>} Formatting the take's frozen formatting decision */
/**
 * The newest recording's destination and formatting.
 * @typedef {{
 *   sid: number,
 *   frozen: Formatting | null,
 *   promise: Promise<Formatting>,
 *   targetApp: string | null,
 *   overlayPressed: boolean,
 * }} TakeContext
 */

const DEFAULT_FORMATTING = freezeFormatting({ styleId: "standard", source: "default" });

// The cleanup config for one take: live settings, plus its frozen formatting.
/**
 * @param {IpcServiceConfig} cleanupCfg
 * @param {Formatting} formatting
 */
function withFormatting(cleanupCfg, formatting) {
  return { ...cleanupCfg, formattingStyle: formatting.styleId };
}

/** @param {{ session: { isCurrent: (sid: number) => boolean, phase: () => string } }} deps */
function createTakeContexts({ session }) {
  const contextDetector = createContextDetector();
  /** @type {TakeContext | null} */
  let takeContext = null;

  // Start looking at the destination WITHOUT delaying capture: the mic and
  // overlay start now; this resolves on its own (bounded by the detector's
  // timeout, and any failure is "unavailable" → the default style). Cleanup
  // work — live passes, priming, the final clean — waits on `promise`, never
  // the recording.
  /**
   * @param {number} sid
   * @param {IpcSettingsValue} formattingCfg the formatting settings (sanitized by resolveFormatting)
   * @returns {TakeContext}
   */
  function begin(sid, formattingCfg) {
    const rules = structuredClone(formattingCfg ?? {});
    // targetApp: the frontmost app's bundle id as the take started (macOS).
    // overlayPressed: the overlay was pressed during this take, which can bring
    // Earheart to the front. Only then does delivery hand the front back to
    // targetApp: without a press, Earheart in front means the user went there
    // (a Settings field, say) and the paste belongs there.
    const frozen = contextDetector.supported ? null : freezeFormatting(resolveFormatting(rules, null));
    /** @type {TakeContext} */
    const take = {
      sid,
      frozen,
      promise: frozen ? Promise.resolve(frozen) : detect(),
      targetApp: null,
      overlayPressed: false,
    };
    // A discarded take may never await detection. Log on a side branch so
    // processTake still sees the rejection when it does await the promise.
    if (!frozen) take.promise.catch((err) => logger.warn("take formatting failed:", err));
    takeContext = take;
    return take;

    function detect() {
      return Promise.resolve()
        .then(() => contextDetector.detect())
        .catch(() => null)
        .then((ctx) => {
          take.targetApp = ctx?.app?.id ?? null;
          take.frozen = freezeFormatting(resolveFormatting(rules, ctx));
          if (take.frozen.source !== "default" && session.isCurrent(sid) && session.phase() === "recording") {
            // The destination and style only (never text or the full URL).
            try {
              windows.sendToOverlay("record:destination", {
                sid,
                label: `${take.frozen.label} · ${formattingStyleById(take.frozen.styleId).label}`,
              });
            } catch {
              // Feedback only; never let it break the take.
            }
          }
          return take.frozen;
        });
    }
  }

  /**
   * @param {number} sid
   * @returns {string | null}
   */
  function targetAppFor(sid) {
    if (!takeContext || takeContext.sid !== sid || !takeContext.overlayPressed) return null;
    return takeContext.targetApp;
  }

  /**
   * @param {number} sid
   * @returns {Promise<Formatting>}
   */
  function formattingFor(sid) {
    if (!takeContext || takeContext.sid !== sid) return Promise.resolve(DEFAULT_FORMATTING);
    return takeContext.frozen ? Promise.resolve(takeContext.frozen) : takeContext.promise;
  }

  // A press on the overlay while the current take is live.
  function markOverlayPressed() {
    if (session.phase() === "idle" || !takeContext || !session.isCurrent(takeContext.sid)) return;
    takeContext.overlayPressed = true;
  }

  return { begin, targetAppFor, formattingFor, markOverlayPressed };
}

module.exports = { createTakeContexts, withFormatting, DEFAULT_FORMATTING };
