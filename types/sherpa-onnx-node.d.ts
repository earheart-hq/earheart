// sherpa-onnx-node ships no typings: the slice of its API that
// main/engines/engine-worker.js uses.
declare module "sherpa-onnx-node" {
  interface OfflineStream {
    acceptWaveform(input: { sampleRate: number; samples: Float32Array }): void;
    /** A per-stream decoding option, e.g. "language" for Cohere Transcribe. */
    setOption(key: string, value: string): void;
  }
  class OfflineRecognizer {
    /** The recognizer config (featConfig, modelConfig, …), passed through as built. */
    constructor(config: object);
    createStream(): OfflineStream;
    decode(stream: OfflineStream): void;
    getResult(stream: OfflineStream): { text?: string } | undefined;
  }
}
