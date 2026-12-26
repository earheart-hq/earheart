// A practice take has exactly one destination, the requesting wizard. Keep it
// outside the dictation session (including snippets that read the clipboard,
// retry storage, History, usage and the paste path).
const { encodeWav, toPcm16 } = require("./util/wav");

/**
 * @param {Pick<import("./ipc-guard").IpcDeps,"engines"|"route">} services
 * @param {IpcSettings} cfg live settings from main, never renderer-provided
 * @param {Float32Array} samples mono, 16 kHz
 * @param {AbortSignal} signal
 */
async function practice({ engines, route }, cfg, samples, signal) {
  if (
    cfg.stt.engine !== "builtin" ||
    (cfg.cleanup.enabled && cfg.cleanup.engine !== "builtin") ||
    !engines.getSttReadiness(cfg.stt).ok
  ) {
    throw new Error("Practice requires local models");
  }
  signal.throwIfAborted();
  const raw = await route.transcribe(encodeWav(toPcm16(samples)), cfg.stt, signal);
  signal.throwIfAborted();
  if (raw.trim() && cfg.cleanup.enabled && engines.getCleanupReadiness(cfg.cleanup).ok) {
    try {
      const text = await route.clean(raw, cfg.cleanup, signal, { maxRecordingSeconds: cfg.audio.maxRecordingSeconds });
      signal.throwIfAborted();
      if (text.trim()) return { text, cleaned: true };
    } catch {
      // Ordinary cleanup failure still leaves the user their raw speech.
      signal.throwIfAborted();
    }
  }
  return { text: raw, cleaned: false };
}
module.exports = { practice };
