// Both decode evaluations load the model on demand and reload after a
// worker exit. A restart is a stop followed by that same lazy load.
function createWorker(model, dir, serviceName, timeoutMs) {
  const { createHost } = require("../main/engines/host");
  const host = createHost({ serviceName });
  let loaded = false;
  host.onExit(() => {
    loaded = false;
  });
  return {
    async transcribe(wav, { onDecodeMs } = {}) {
      if (!loaded) {
        await host.request("load-stt", { dir, sherpa: model.sherpa, modelId: model.id }, { timeoutMs: 600000 });
        loaded = true;
      }
      const ab = wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength);
      const reply = await host.request("transcribe", { wav: ab }, { timeoutMs: timeoutMs(wav) });
      if (onDecodeMs && Number.isFinite(reply?.decodeMs)) onDecodeMs(reply.decodeMs);
      return (reply?.text || "").trim();
    },
    stop: () => host.stop(),
  };
}

module.exports = { createWorker };
