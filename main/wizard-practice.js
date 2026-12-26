// A practice take has exactly one destination, the requesting wizard. Keep it
// outside the dictation session (including snippets that read the clipboard,
// retry storage, History, usage and the paste path).
const { encodeWav, toPcm16 } = require("./util/wav");
const { withRetry } = require("./util/retry");

/** @param {IpcSettings} cfg */
function localPractice(cfg) {
  return cfg.stt.engine === "builtin" && (!cfg.cleanup.enabled || cfg.cleanup.engine === "builtin");
}

/**
 * @param {Pick<import("./ipc-guard").IpcDeps,"engines"|"route">} services
 * @param {IpcSettings} cfg live settings from main, never renderer-provided
 * @param {Float32Array} samples mono, 16 kHz
 * @param {AbortSignal} signal
 * @param {(stage: IpcPracticeStage) => void} [report]
 */
async function practice({ engines, route }, cfg, samples, signal, report = () => {}) {
  if (!localPractice(cfg) || !engines.getSttReadiness(cfg.stt).ok) {
    throw new Error("Practice requires local models");
  }
  signal.throwIfAborted();
  const wav = encodeWav(toPcm16(samples));
  const raw = await withRetry(() => route.transcribe(wav, cfg.stt, signal), {
    signal,
    onRetry: () => report("retrying"),
  });
  signal.throwIfAborted();
  if (raw.trim() && cfg.cleanup.enabled && engines.getCleanupReadiness(cfg.cleanup).ok) {
    report("cleaning");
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
module.exports = { localPractice, practice };
