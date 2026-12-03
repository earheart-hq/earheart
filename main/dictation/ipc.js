// The pipeline's IPC handlers: the overlay's answers about the take it is
// recording, and the failure card's buttons. Registered once, from
// pipeline.init(), through main/ipc-guard.js (which checks each sender and
// payload before a handler runs).

const electron = require("electron");
const { guardIpc } = require("../ipc-guard");
const windows = require("../windows");
const { overlayStatus, hideOverlaySoon } = require("./overlay-bridge");

/** @typedef {import("../live-preview").PartialAudio} PartialAudio */

// Every event carrying a session id is dropped unless it is the current one:
// a late answer from a torn-down take must not touch the next.
/**
 * @param {{
 *   session: ReturnType<typeof import("./session").createSession>,
 *   livePreview: ReturnType<typeof import("../live-preview").createLivePreview>,
 *   takes: ReturnType<typeof import("./take-context").createTakeContexts>,
 *   processTake: (sid: number, wav: ArrayBuffer | Buffer, opts: { purpose: string }) => unknown,
 *   retry: ReturnType<typeof import("./retry").createFailedTakeRetry>,
 *   cancel: () => void,
 * }} deps
 */
function registerPipelineIpc({ session, livePreview, takes, processTake, retry, cancel }) {
  const ipcMain = guardIpc(electron.ipcMain);
  ipcMain.on(
    "audio:captured",
    (_event, { sid, wav } = /** @type {IpcSendContract["audio:captured"]["payload"]} */ ({})) => {
      if (!session.isCurrent(sid) || !session.can("captured")) return;
      // The overlay sends an ArrayBuffer; the guard also lets other views through.
      processTake(sid, /** @type {ArrayBuffer} */ (wav), { purpose: session.purpose });
    }
  );

  // `fromSample` must be forwarded: it is the contiguity check that lets the
  // committed chunk decodes stand in for the final transcript's prefix. Dropping
  // it marks every snapshot broken, so the final pass silently falls back to
  // decoding the whole recording in one shot. `hasSpeech` is the other half of
  // that trust — without it a chunk that decoded to nothing is taken at its
  // word and the speech inside it is never decoded again.
  ipcMain.on(
    "audio:partial",
    (
      _event,
      { sid, seq, final, fromSample, hasSpeech, wav } = /** @type {IpcSendContract["audio:partial"]["payload"]} */ ({})
    ) => {
      // The overlay sends an ArrayBuffer; the guard also lets other views through.
      livePreview.handleAudio(sid, /** @type {PartialAudio} */ ({ seq, final, fromSample, hasSpeech, wav }));
    }
  );

  ipcMain.on(
    "record:capture",
    (_event, { sid, live } = /** @type {IpcSendContract["record:capture"]["payload"]} */ ({})) => {
      // A malformed edge is dropped, not read as "stopped": un-ducking mid-take
      // on a bad message would be as wrong as ducking on one.
      if (!session.isCurrent(sid) || session.phase() !== "recording" || typeof live !== "boolean") return;
      session.setCapturing(live);
    }
  );

  // A press on the overlay while a take is live (recording or finishing).
  ipcMain.on("overlay:pointer", () => takes.markOverlayPressed());

  ipcMain.on(
    "record:cancelled",
    (_event, { sid } = /** @type {IpcSendContract["record:cancelled"]["payload"]} */ ({})) => {
      if (!session.isCurrent(sid)) return;
      session.endCommand(sid, "cancelled");
      livePreview.cancel();
      if (session.can("overlayCancelled")) session.dispatch("overlayCancelled");
      windows.hideOverlay();
    }
  );

  ipcMain.on(
    "record:error",
    (_event, { sid, message } = /** @type {IpcSendContract["record:error"]["payload"]} */ ({})) => {
      if (!session.isCurrent(sid)) return;
      session.endCommand(sid, "error", typeof message === "string" ? message.slice(0, 200) : undefined);
      livePreview.cancel();
      if (session.can("overlayError")) session.dispatch("overlayError");
      overlayStatus("error", { message });
      hideOverlaySoon(session, sid, 5000);
    }
  );

  // The failure card's Retry / Discard pills.
  ipcMain.on("pipeline:retry", () => retry.retry());
  ipcMain.on("pipeline:discard-take", () => retry.discard());

  ipcMain.on("pipeline:cancel", (_event, { dismiss } = {}) => {
    if (dismiss) windows.hideOverlay();
    else cancel();
  });
}

module.exports = { registerPipelineIpc };
