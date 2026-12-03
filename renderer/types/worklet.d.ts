// The AudioWorkletGlobalScope names recorder-worklet.js runs with, for the
// renderer type-check (tsconfig.renderer.json, epic #427 M6). TypeScript's DOM
// lib describes the page side of audio worklets (AudioWorkletNode) but not the
// worklet thread's own scope, so the few names the processor uses are here.

declare const sampleRate: number;
declare const currentFrame: number;

declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}

declare function registerProcessor(name: string, processorCtor: new () => AudioWorkletProcessor): void;
