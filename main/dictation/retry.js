// The last take whose transcription failed, held in memory so it can be
// transcribed again without dictating it again (#293; see failed-take.js),
// and the retry that runs it.
//
// Its own listeners, not the state listeners: holding a take doesn't change
// the dictation state, and the update prompt waits on that state.

const windows = require("../windows");
const { createFailedTake } = require("../failed-take");
const { whenOverlayReady } = require("./overlay-bridge");
const logger = require("../util/logger");
const { emit } = require("../util/emit");

// `blocked()`: the Commands palette asked to be dismissed first.
// `beforeRun()`: called as a retry starts (a History retranscription yields).
// `runTake(sid, wav, opts)`: the take processor.
/** @typedef {import("./take-context").Formatting} Formatting */
/** @typedef {ReturnType<ReturnType<typeof createFailedTake>["info"]>} FailedTakeInfo */

/**
 * @param {{
 *   session: ReturnType<typeof import("./session").createSession>,
 *   blocked: () => boolean,
 *   beforeRun: () => void,
 *   runTake: (sid: number, wav: Buffer, opts: { retry: boolean, formatting: Formatting | null }) => unknown,
 * }} deps
 */
function createFailedTakeRetry({ session, blocked, beforeRun, runTake }) {
  /** @type {Set<(info: FailedTakeInfo) => void>} */
  const listeners = new Set();
  // The frozen formatting decision (take-context.js) of the held take.
  /** @type {Formatting | null} */
  let heldFormatting = null;
  const failedTake = createFailedTake({
    onChange: (info) => {
      if (!info) heldFormatting = null;
      // A card still offering Retry (an update prompt can pin it past the
      // expiry) must stop offering what's gone.
      if (!info) windows.sendToOverlay("pipeline:take-released");
      emit(listeners, [info], logger, "failed-take");
    },
  });

  // Transcribe the held failed take again, with the settings as they are now —
  // the user may have restored the service or switched engines meanwhile. A
  // fresh session: whatever the failed one left behind can't touch this run,
  // and starting a new dictation while it waits for the overlay supersedes it.
  //
  // The take stays held (and offered in the tray) until the run really starts:
  // waiting for a reloading overlay, or being superseded by a new dictation
  // meanwhile, must not cost the recording.
  function retry() {
    if (blocked()) return false;
    // One retry at a time: "retrying" can't take another `retry`.
    if (!failedTake.info() || !session.can("retry")) return false;
    beforeRun();
    const sid = session.next();
    session.dispatch("retry");
    // Only this attempt, still waiting: a retry that was superseded, cancelled
    // or whose load already failed is over.
    const waiting = () => session.isCurrent(sid) && session.state === "retrying";
    const win = windows.createOverlay();
    const begin = () => {
      if (!waiting()) return;
      const formatting = heldFormatting; // before take() releases it
      const wav = failedTake.take();
      if (!wav) {
        session.dispatch("release"); // discarded or expired meanwhile
        return;
      }
      windows.showOverlay();
      runTake(sid, wav, { retry: true, formatting });
    };
    // A load that fails never finishes: don't let it block every later retry.
    // The take stays held for one.
    whenOverlayReady(win, begin, () => {
      if (waiting()) session.dispatch("overlayFailed");
    });
    return true;
  }

  // Release the held failed take (overlay Discard, tray, `earheart --discard`).
  function discard() {
    const had = failedTake.discard();
    if (had && session.phase() === "idle") windows.hideOverlay();
    return had;
  }

  return {
    failedTake,
    /** @param {Formatting} formatting */
    setFormatting: (formatting) => {
      heldFormatting = formatting;
    },
    retry,
    discard,
    info: () => failedTake.info(),
    /** @param {(info: FailedTakeInfo) => void} listener */
    onChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

module.exports = { createFailedTakeRetry };
