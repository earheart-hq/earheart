// Runs in an Electron utilityProcess: hosts the in-process STT (sherpa-onnx /
// Parakeet) and cleanup (node-llama-cpp / GGUF) engines, off the main process
// so a long inference or a native crash never freezes the UI.
//
// The native modules are required lazily and defensively: if they aren't
// installed (or a model isn't downloaded yet) the worker answers with a clear
// error. Routing does not retry through HTTP: STT failures surface in the
// pipeline (with any recovered text preserved), and cleanup failures use the
// raw transcript.
//
// Protocol: the parent posts { id, type, ...args }; we reply with
// { id, ok: true, result } or { id, ok: false, error }. Long-running handlers
// may post interim { id, progress } messages before the reply; the host routes
// them to the caller's onProgress without settling the request. Every pending
// request also gets a periodic { id, heartbeat: true } (see startHeartbeat).
//
// Cleanup load, disposal, prefill and generation share one lifecycle queue.
// Each clean/prime carries its own model descriptor so overlapping callers
// cannot generate on another caller's selected model. Cancellation bypasses
// the queue and aborts registered work, including work waiting for a cold load.

const path = require("node:path");
const { wavToFloat32, SAMPLE_RATE } = require("../util/wav");
const { COHERE_MODEL_TYPE, cohereLanguage } = require("./cohere");
const {
  CLEAN_CONTEXT_MIN,
  cleanContextNeed,
  cleanContextSize,
  cleanMaxTokens,
  cleanBudgetError,
  cleanupError,
  CLEAN_CONTEXT_MAX,
} = require("../util/clean-budget");
const { transformContextNeed, transformError } = require("../util/transform-turn");
const {
  cleanupUserTurn,
  cleanupTurnPrefix,
  cleanupSamplingOptions,
  cleanupChatWrapper,
} = require("../util/cleanup-turn");

const port = process.parentPort;

/** @import { Llama, LlamaModel, LlamaContext, LlamaChatSession } from "node-llama-cpp" */
/** @typedef {typeof import("node-llama-cpp")} LlamaModule */
// sherpa-onnx-node's API as declared in types/sherpa-onnx-node.d.ts.
/** @typedef {import("sherpa-onnx-node").OfflineStream} SherpaStream */
/** @typedef {import("sherpa-onnx-node").OfflineRecognizer} SherpaRecognizer */
/** @typedef {typeof import("sherpa-onnx-node")} SherpaModule */
// A model's `sherpa` map (registry.js): its files, relative to its directory.
/** @typedef {{ encoder: string, decoder: string, joiner?: string, tokens: string, modelType?: string }} SherpaConfig */
/** @typedef {{ numThreads: number, provider: string }} SttRuntime */
// The cleanup model descriptor main sends with every request (cleanupModel in ./index.js).
/**
 * @typedef {{
 *   modelId?: string,
 *   modelPath: string,
 *   contextSize?: number,
 *   transcriptTokens?: number,
 *   cpuOnly?: boolean,
 * }} CleanupModel
 */
/** @typedef {{ temperature?: number, topP?: number, topK?: number, minP?: number } | null} CleanupSampling */
/** @typedef {string | number} OperationId */
/** @typedef {(progress: number) => void} ProgressEmitter */

// The worker has no file logger (that needs Electron's app object), and its
// stderr is only inherited to a console a packaged app doesn't have. So an
// escaped error would otherwise exit the process with code 1 and leave no
// trace. Send it to the parent, which writes it to the log, then exit as Node
// would have: after this the worker's state is unknown.
const FATAL_EXIT_DELAY_MS = 200; // let the message flush before exiting
/**
 * @param {string} kind
 * @param {unknown} err
 */
function reportFatal(kind, err) {
  const e = err instanceof Error ? err : new Error(String(err));
  try {
    port.postMessage({ fatal: { kind, message: e.message, stack: e.stack } });
  } catch {
    // parent already gone
  }
  setTimeout(() => process.exit(1), FATAL_EXIT_DELAY_MS);
}
// Unit tests load this file against a stub `process` that has no event API.
if (typeof process.on === "function") {
  process.on("uncaughtException", (err) => reportFatal("uncaughtException", err));
  process.on("unhandledRejection", (err) => reportFatal("unhandledRejection", err));
}

// Parakeet's mel-feature dimension, fixed by the model. Cohere Transcribe
// uses 128 (sherpa's Cohere recognizer also forces it).
const FEATURE_DIM = 80;
const COHERE_FEATURE_DIM = 128;
/** @type {SherpaRecognizer | null} */
let recognizer = null; // sherpa-onnx OfflineRecognizer
/** @type {string | null} */
let sttModelId = null;
/** @type {SttRuntime | null} */
let sttRuntime = null; // { numThreads, provider } the recognizer was built with
/** @type {string | null} */
let sttKind = null; // the resident model's family: "transducer" | "whisper" | "cohere"

/** @type {Llama | null} */
let llama = null; // node-llama-cpp instance
/** @type {boolean | null | undefined} */
let llamaGpuMode; // undefined until first load; null = auto, false = CPU
let gpuFailed = false; // a model failed on the GPU and loaded on the CPU (see loadCleanup)
/** @type {LlamaModel | null} */
let llamaModel = null;
/** @type {LlamaContext | null} */
let llamaContext = null;
/** @type {LlamaChatSession | null} */
let llamaSession = null;
/** @type {string | null} */
let cleanupModelPath = null;
// The context size main asked for (the floor), 0 = none loaded. The context
// itself (llamaContext.contextSize) can be larger once fitCleanupContext has
// measured the instructions.
let cleanupContextSize = 0;
// A grown size this model already failed to allocate, so a busy GPU isn't
// asked for it again on every dictation; 0 = none failed.
let cleanupGrowFailedAt = 0;

// A failure crosses the process boundary as its message plus, when they are
// strings, its `code` and `name`, and any `params` — host.js rebuilds the
// Error from them (keeping only finite numbers of `params`), so callers
// classify on those rather than on the English text.
/**
 * @param {number} id
 * @param {Promise<unknown>} promise
 */
function reply(id, promise) {
  Promise.resolve(promise)
    .then((result) => port.postMessage({ id, ok: true, result }))
    .catch((err) => {
      /** @type {{ id: number, ok: false, error: string, code?: string, name?: string, params?: Record<string, number> }} */
      const msg = { id, ok: false, error: String(err?.message || err) };
      if (typeof err?.code === "string") msg.code = err.code;
      if (typeof err?.name === "string" && err.name !== "Error") msg.name = err.name;
      // The numbers a coded error explains itself with (cleanBudgetError).
      // Finite numbers only: anything else may not even be cloneable, and a
      // reply that fails to post would leave the request hanging.
      if (err?.params && typeof err.params === "object") {
        const params = Object.entries(err.params).filter(([, v]) => typeof v === "number" && Number.isFinite(v));
        if (params.length) msg.params = Object.fromEntries(params);
      }
      port.postMessage(msg);
    });
}

// A cleanup op stopped by cancel-clean. Named like a DOM abort so callers'
// AbortError checks see it; the message is kept as callers have always seen it.
function cancelledError() {
  return Object.assign(new Error("cleanup cancelled"), { name: "AbortError", code: "CLEANUP_CANCELLED" });
}

// Interim { id, progress } sender for a request, throttled at the source so a
// per-token callback can't flood the IPC channel. Timestamp-based (no timers),
// so nothing outlives the request — a dropped trailing update is fine because
// the reply itself is the final word.
const PROGRESS_INTERVAL_MS = 100;
// Streamed cleanup progress never claims completion — only the reply does.
const CLEAN_PROGRESS_CAP = 0.99;

// While a request is pending the worker says it is alive every
// HEARTBEAT_INTERVAL_MS with { id, heartbeat: true }, which re-arms the host's
// silence deadline without moving the caller's progress (host.js). A cleanup
// queued behind another, a cold model load and a long prompt evaluation have
// no progress to report, and on a big model on the CPU they outlast that
// deadline: the worker was retired mid-load, retried, and the dictation fell
// back to the raw text minutes later. A synchronous native call (an STT
// decode) blocks this timer too, so a wedged decode still times out.
const HEARTBEAT_INTERVAL_MS = 10000;

/** @param {number} id */
function startHeartbeat(id) {
  const timer = setInterval(() => port.postMessage({ id, heartbeat: true }), HEARTBEAT_INTERVAL_MS);
  // The parent port keeps the process alive; this timer never should.
  if (timer && typeof timer.unref === "function") timer.unref();
  return () => clearInterval(timer);
}

/**
 * @param {number} id
 * @returns {ProgressEmitter}
 */
function makeProgressEmitter(id) {
  let lastSentAt = 0;
  return (progress) => {
    const now = Date.now();
    if (now - lastSentAt < PROGRESS_INTERVAL_MS) return;
    lastSentAt = now;
    port.postMessage({ id, progress });
  };
}

/* ---------------- speech-to-text (sherpa-onnx / Parakeet) ---------------- */

const TRANSDUCER_TYPES = new Set(["transducer", "nemo_transducer"]);

// The sherpa model family a `sherpa` map declares: a joiner makes a
// transducer (entries saved before modelType existed are NeMo ones), Whisper
// and Cohere Transcribe have to say so in modelType. A missing joiner alone is not a family — other
// encoder-decoder models (NeMo Canary …) look the same and would load into
// the Whisper config wrongly — so it, a contradiction, or an unknown type is
// refused before the current recognizer is dropped.
/** @param {SherpaConfig} sherpa */
function sttFamily(sherpa) {
  const type = sherpa.modelType;
  if (sherpa.joiner && (!type || TRANSDUCER_TYPES.has(type))) {
    return { family: "transducer", modelType: type || "nemo_transducer" };
  }
  if (!sherpa.joiner && type === "whisper") return { family: "whisper", modelType: type };
  if (!sherpa.joiner && type === COHERE_MODEL_TYPE) return { family: "cohere", modelType: type };
  throw new Error(
    `Unsupported speech model configuration (${type ? `type "${type}"` : "no model type"}, ` +
      `${sherpa.joiner ? "with" : "without"} a joiner) — Earheart runs transducer, Whisper and Cohere Transcribe models`
  );
}

/** @param {{ dir: string, sherpa: SherpaConfig, modelId: string }} args */
async function loadStt({ dir, sherpa, modelId }) {
  if (recognizer && sttModelId === modelId) return { ready: true, ...sttRuntime };
  const { family: kind, modelType } = sttFamily(sherpa);
  /** @type {SherpaModule} */
  let sherpaOnnx;
  try {
    sherpaOnnx = require("sherpa-onnx-node");
  } catch (err) {
    throw new Error(`sherpa-onnx-node not available: ${/** @type {Error} */ (err).message}`);
  }
  // Drop the previous recognizer before swapping models (the cleanup engine
  // does the same via disposeCleanup).
  await disposeStt();
  const encoder = path.join(dir, sherpa.encoder);
  const decoder = path.join(dir, sherpa.decoder);
  // sherpa reads whichever sub-config is set, so pass exactly one.
  // Cohere: punctuation and inverse text normalization on, asking for
  // written form ("25%", "$1,200") the way Parakeet writes it. (The 03-2026
  // export already writes numbers that way with ITN off; the flag is set so
  // the request doesn't depend on it.) The language is set per stream in
  // transcribe(). sherpa picks the Cohere recognizer by its encoder, so no
  // modelType is passed for it.
  /** @type {Record<string, object>} */
  const family =
    kind === "transducer"
      ? { transducer: { encoder, decoder, joiner: path.join(dir, /** @type {string} */ (sherpa.joiner)) } }
      : kind === "cohere"
        ? { cohereTranscribe: { encoder, decoder, usePunct: 1, useItn: 1 } }
        : { whisper: { encoder, decoder } };
  const runtime = {
    // Cap 8, not 4: decode is memory-bound and stops scaling there (~20%
    // faster than 4 threads on an 8+-core desktop; more threads regress).
    numThreads: Math.max(1, Math.min(8, require("node:os").cpus().length - 1)),
    provider: "cpu",
  };
  recognizer = new sherpaOnnx.OfflineRecognizer({
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: kind === "cohere" ? COHERE_FEATURE_DIM : FEATURE_DIM },
    modelConfig: {
      ...family,
      tokens: path.join(dir, sherpa.tokens),
      ...runtime,
      ...(kind === "cohere" ? {} : { modelType }),
      debug: false,
    },
  });
  sttModelId = modelId;
  sttKind = kind;
  port.postMessage({ loadedModel: modelId });
  sttRuntime = runtime;
  // Reported back so a caller can record the thread count the recognizer
  // actually got (scripts/eval-stt.js refuses a measurement that doesn't
  // match the app's), rather than assume it.
  return { ready: true, ...runtime };
}

// Transducer and Whisper models ignore the per-request language option and
// detect the language themselves. Cohere Transcribe can't: it needs the
// language for its decoder prompt and decodes nothing without one, so a
// request without a language it knows is refused (the engines facade refuses
// it first, with words for the user; this is the backstop).
//
// `modelId` names the model the caller loaded for this request. Another
// caller's load-stt can land in between (a Settings test during a dictation),
// so a request for a model that is no longer resident is refused with
// STT_MODEL_MISMATCH rather than decoded on the wrong one. A request without
// one (scripts) takes whatever is resident.
/** @param {{ wav: Buffer | ArrayBuffer, modelId?: string, language?: string }} args */
async function transcribe({ wav, modelId, language }) {
  if (!recognizer) throw new Error("STT model not loaded");
  if (modelId && modelId !== sttModelId) {
    throw Object.assign(new Error("Another speech model was loaded in the meantime"), { code: "STT_MODEL_MISMATCH" });
  }
  const buf = Buffer.isBuffer(wav) ? wav : Buffer.from(wav);
  const { samples, sampleRate } = wavToFloat32(buf);
  const cohereLang = sttKind === "cohere" ? cohereLanguage(language) : null;
  if (sttKind === "cohere" && !cohereLang) {
    throw Object.assign(new Error(`Cohere Transcribe needs a supported language, got "${language || ""}"`), {
      code: "STT_LANGUAGE_REQUIRED",
    });
  }
  const stream = recognizer.createStream();
  if (cohereLang) stream.setOption("language", cohereLang);
  stream.acceptWaveform({ sampleRate, samples });
  // Time the decode here, where nothing else can leak in: measured from the
  // pipeline it would include model loads and queueing behind an in-flight
  // live-preview decode on this single-threaded worker — poisoning the
  // realtime-factor estimate that paces the transcribing bar.
  const startedAt = Date.now();
  recognizer.decode(stream);
  const decodeMs = Date.now() - startedAt;
  const result = recognizer.getResult(stream);
  return { text: (result?.text ? result.text : "").trim(), decodeMs };
}

/* ---------------- cleanup (node-llama-cpp / GGUF) ---------------- */

// Replace the cleanup context with one of `contextSize` tokens, keeping the
// model. The session is bound to the old context's sequence, so it goes too.
/** @param {number} contextSize */
async function rebuildCleanupContext(contextSize) {
  if (llamaSession?.dispose) llamaSession.dispose();
  llamaSession = null;
  const old = llamaContext;
  llamaContext = null;
  if (old?.dispose) await old.dispose();
  llamaContext = await /** @type {LlamaModel} */ (llamaModel).createContext({ contextSize });
}

/** @type {Promise<LlamaModule> | null} */
let llamaModPromise = null;
function getLlamaModule() {
  if (!llamaModPromise) {
    llamaModPromise = import("node-llama-cpp").catch((err) => {
      llamaModPromise = null;
      throw new Error(`node-llama-cpp not available: ${err.message}`);
    });
  }
  return llamaModPromise;
}

/** @param {CleanupModel} model */
async function loadCleanup({ modelId, modelPath, contextSize, cpuOnly }) {
  const wanted = contextSize || CLEAN_CONTEXT_MIN;
  if (llamaModel && llamaContext && cleanupModelPath === modelPath) {
    if (cleanupContextSize === wanted) return { ready: true };
    // Same model, new floor (Max dictation length changed): the context is
    // allocated with the model's runtime, so rebuild just the context when it
    // is now too small. A failure falls through to a full reload below.
    try {
      if (llamaContext.contextSize < wanted) await rebuildCleanupContext(wanted);
      cleanupContextSize = wanted;
      cleanupGrowFailedAt = 0;
      return { ready: true };
    } catch (err) {
      console.error(`[engine-worker] cleanup context resize failed (${/** @type {Error} */ (err).message}); reloading`);
      // The context is gone; never leave a model that looks loaded without one.
      await disposeCleanup();
    }
  }
  // node-llama-cpp v3 is ESM-only; reach it via dynamic import from CommonJS.
  const mod = await getLlamaModule();
  await disposeCleanup();
  // GPU auto-detect first, then a CPU retry: getLlama() happily picks a GPU
  // whose free VRAM can't actually fit the model + context (a busy desktop
  // GPU), and the failure only surfaces at loadModel/createContext. Without
  // the retry that machine loses cleanup entirely (every dictation falls back
  // to the raw transcript).
  //
  // Skip the GPU attempt entirely when the caller asks for CPU-only. That's
  // set on an emulated Windows-on-ARM / Rosetta host (see index.js), where the
  // GPU probe faults hard enough to kill this process — an uncatchable crash
  // the retry below can't rescue. EARHEART_LLAMA_GPU=off forces the same path.
  //
  // A GPU that failed where the CPU then succeeded is remembered for this
  // worker's lifetime (gpuFailed): every model switch or reload would
  // otherwise repeat the slow failing GPU load. A worker restart (idle
  // eviction, a crash) probes again. A model that fails on the CPU too proved
  // nothing about the GPU, so it doesn't count.
  const forceCpu = cpuOnly === true || process.env.EARHEART_LLAMA_GPU === "off";
  const attempts = forceCpu || gpuFailed ? [false] : [null, false];
  let lastErr = null;
  let failedOnGpu = false;
  for (const gpu of attempts) {
    try {
      if (!llama || llamaGpuMode !== gpu) {
        await disposeLlama(); // the other backend's runtime, if any
        llama = await mod.getLlama(gpu === false ? { gpu: false } : {});
        llamaGpuMode = gpu;
      }
      llamaModel = await llama.loadModel({ modelPath });
      llamaContext = await llamaModel.createContext({ contextSize: wanted });
      llamaSession = null;
      cleanupModelPath = modelPath;
      if (modelId) port.postMessage({ loadedModel: modelId });
      cleanupContextSize = wanted;
      if (gpu === false && failedOnGpu) gpuFailed = true;
      return { ready: true };
    } catch (err) {
      lastErr = err;
      await disposeCleanup();
      if (gpu !== false) {
        console.error(
          `[engine-worker] cleanup load on GPU failed (${/** @type {Error} */ (err).message}); retrying on CPU`
        );
        failedOnGpu = true;
        // Release the failed backend (driver and VRAM state) before the CPU
        // retry builds its own.
        await disposeLlama();
      }
    }
  }
  throw lastErr;
}

// Drop the llama.cpp runtime itself (its backend, and the GPU driver state a
// GPU one holds). Only ever after disposeCleanup(): no model may outlive it.
async function disposeLlama() {
  const old = llama;
  llama = null;
  llamaGpuMode = undefined;
  if (!old || typeof old.dispose !== "function") return;
  try {
    await old.dispose();
  } catch {
    // Best effort; the replacement is built either way.
  }
}

// The cleanup session is single-instance mutable state (resetChatHistory +
// prompt/preload must never interleave), but its callers overlap by design:
// the pipeline cancels live-preview cleans and prefill-primes while decoding.
// Model loads/disposal also run through this queue. Each cancellable op gets an
// AbortController registered while queued/running — "cancel-clean" aborts them
// all, which both stops an in-flight generation (freeing the worker for the
// final clean) and skips queued ops before they start.
/** @type {Promise<unknown>} */
let cleanupQueue = Promise.resolve();
/** @type {Map<AbortController, OperationId | undefined>} */
const cleanupAborts = new Map();

/**
 * @template T
 * @param {(signal: AbortSignal) => Promise<T>} fn
 * @param {OperationId} [operationId]
 * @param {boolean} [cancellable]
 * @returns {Promise<T>}
 */
function queuedCleanupOp(fn, operationId, cancellable = true) {
  const ac = new AbortController();
  if (cancellable) cleanupAborts.set(ac, operationId);
  const run = cleanupQueue.then(async () => {
    try {
      if (ac.signal.aborted) throw cancelledError();
      return await fn(ac.signal);
    } finally {
      cleanupAborts.delete(ac);
    }
  });
  cleanupQueue = run.catch(() => {});
  return run;
}

/** @param {{ operationId?: string | number }} [opts] */
async function cancelClean({ operationId } = {}) {
  let cancelled = 0;
  for (const [ac, id] of cleanupAborts) {
    if (operationId == null || id === operationId) {
      ac.abort();
      cancelled++;
    }
  }
  return { cancelled };
}

// Lazily create (or reset) the single chat session all cleanup ops share.
// No systemPrompt: tested against Gemma 1B, putting the cleanup rules in the
// chat system prompt makes the small model behave like an assistant and
// answer/expand the dictation instead of cleaning it. Inlining the rules and
// the transcript into a single user turn keeps it in "transform this text"
// mode and returns just the cleaned text. (See scripts/try-cleanup-prompts.)
/** @param {LlamaModule} mod */
function freshSession(mod) {
  if (!llamaSession) {
    llamaSession = new mod.LlamaChatSession({
      contextSequence: /** @type {LlamaContext} */ (llamaContext).getSequence(),
      // loadCleanup has set the model before any session is made.
      chatWrapper: cleanupChatWrapper(mod, /** @type {LlamaModel} */ (llamaModel)),
    });
  } else {
    llamaSession.resetChatHistory();
  }
  return llamaSession;
}

// Tokens in the instructions alone (rules, style directive, dictionary), as the
// turn's prefix carries them; null when the tokenizer won't count.
/** @param {string | undefined} systemPrompt */
function instructionTokens(systemPrompt) {
  try {
    return /** @type {LlamaModel} */ (llamaModel).tokenize(cleanupTurnPrefix(systemPrompt || "", "")).length;
  } catch {
    return null;
  }
}

// Size the context for the real instructions (#297). Main sizes it before
// anything is measured, with a fixed allowance for the instructions
// (cleanContextFor); a token-dense dictionary or a long custom prompt can
// outgrow that, and then even a short dictation is refused. Grow to fit —
// never past CLEAN_CONTEXT_MAX, the memory ceiling — and come back down to
// main's size once they shrink. Only the context is rebuilt, not the model.
//
// The size covers the longest dictation allowed, not this one, so prime and
// clean agree on it and the primed prefix survives. When a grow can't be
// allocated (a busy GPU, a tight machine), main's size is restored and the
// turn goes on: assertCleanBudget then judges the turn actually being run, so
// a short dictation that fits main's size still cleans, as it did before.
// Only losing the context altogether throws.
/**
 * @param {CleanupModel} model
 * @param {string | undefined} systemPrompt
 * @param {number | undefined} outputRatio
 */
async function fitCleanupContext(model, systemPrompt, outputRatio) {
  if (!llamaModel || !llamaContext || !Number.isFinite(model?.transcriptTokens)) return;
  const instructions = instructionTokens(systemPrompt);
  if (instructions === null) return;
  const floor = cleanupContextSize;
  let wanted = cleanContextSize(instructions, /** @type {number} */ (model.transcriptTokens), outputRatio);
  // Not past what the model was trained on (unless main's floor already is):
  // a custom GGUF with a short training context degrades when stretched. The
  // cap is rounded down to a power of two, so every size stays on the doubling
  // steps llama.cpp keeps exactly and the size check below can match.
  const trained = llamaModel.trainContextSize;
  if (Number.isFinite(trained) && trained > 0) wanted = Math.min(wanted, 2 ** Math.floor(Math.log2(trained)));
  wanted = Math.max(floor, wanted);
  while (cleanupGrowFailedAt && wanted >= cleanupGrowFailedAt && wanted > floor) {
    wanted = Math.max(floor, wanted / 2);
  }
  if (wanted === llamaContext.contextSize) return;
  try {
    await rebuildCleanupContext(wanted);
  } catch (err) {
    if (wanted > floor) cleanupGrowFailedAt = wanted;
    console.error(
      `[engine-worker] cleanup context of ${wanted} tokens failed (${/** @type {Error} */ (err).message}); keeping ${floor}`
    );
    try {
      await rebuildCleanupContext(floor);
    } catch (floorErr) {
      await disposeCleanup();
      throw new Error(`Could not rebuild the cleanup context (${/** @type {Error} */ (floorErr).message})`);
    }
  }
}

// Refuse a turn that cannot fit in the context instead of letting llama.cpp's
// context shift silently drop the start of the transcript — a cleaned result
// that quietly loses the user's words is worse than no cleaning at all, and the
// caller falls back to the raw transcript (and says so) on a throw. The
// arithmetic and the message live in main/util/clean-budget.js, where they are
// testable; what stays here is the part that needs the loaded model.
//
// Both soft cases return rather than throw: nothing loaded is the caller's
// existing error to raise, and a tokenizer that won't count is no reason to
// refuse a turn that may well fit.
/**
 * @param {string} userTurn
 * @param {string} transcript
 * @param {string | undefined} systemPrompt
 * @param {number | undefined} outputRatio
 */
function assertCleanBudget(userTurn, transcript, systemPrompt, outputRatio) {
  if (!llamaModel || !llamaContext) return;
  let needed;
  try {
    needed = cleanContextNeed(
      llamaModel.tokenize(userTurn).length,
      llamaModel.tokenize(transcript).length,
      outputRatio
    );
  } catch {
    return; // tokenizer unavailable: let the generation try anyway
  }
  const available = llamaContext.contextSize;
  if (needed > available) {
    throw cleanBudgetError(needed, available, instructionTokens(systemPrompt) || 0);
  }
}

// Transcript length in tokens, for the generation cap. Falls back to a
// deliberately generous character estimate when the tokenizer isn't there: the
// cap is a guard against a runaway, and a loose guard beats none.
/** @param {string} transcript */
function transcriptTokens(transcript) {
  try {
    return /** @type {LlamaModel} */ (llamaModel).tokenize(transcript).length;
  } catch {
    return Math.ceil(transcript.length / 3);
  }
}

/**
 * @param {{
 *   model: CleanupModel,
 *   operationId?: OperationId,
 *   transcript: string,
 *   systemPrompt?: string,
 *   sampling?: CleanupSampling,
 *   outputRatio?: number,
 * }} args
 * @param {ProgressEmitter} [emitProgress]
 */
async function clean({ model, operationId, transcript, systemPrompt, sampling, outputRatio }, emitProgress) {
  return queuedCleanupOp(async (signal) => {
    await loadCleanup(model);
    // A load can't be interrupted, but sizing the context for a turn that was
    // cancelled meanwhile would be wasted work.
    if (signal.aborted) throw cancelledError();
    await fitCleanupContext(model, systemPrompt, outputRatio);
    if (signal.aborted) throw cancelledError();
    const mod = await getLlamaModule();
    const session = freshSession(mod);
    // Re-prompting with the same leading text re-uses the context's evaluated
    // state (llama.cpp skips the shared token prefix), which is what makes the
    // prefill-ahead of "prime-cleanup" pay off here.
    // main always sends the resolved prompt (resolveCleanup in engines/index.js).
    const userTurn = cleanupUserTurn(/** @type {string} */ (systemPrompt), transcript);
    assertCleanBudget(userTurn, transcript, systemPrompt, outputRatio);
    // Cleaned output tracks the input's length closely (punctuation in, fillers
    // out), so generated-chars / transcript-chars is an honest progress ratio.
    const total = Math.max(1, transcript.length);
    let generated = 0;
    const { responseText, stopReason } = await session.promptWithMeta(userTurn, {
      ...cleanupSamplingOptions(sampling),
      signal,
      maxTokens: cleanMaxTokens(transcriptTokens(transcript), outputRatio),
      onTextChunk: (text) => {
        generated += text.length;
        if (emitProgress) emitProgress(Math.min(CLEAN_PROGRESS_CAP, generated / total));
      },
    });
    // Hitting the cap means the model never finished: it may have reasoned,
    // looped or written past the allowed output. Those make the text on
    // screen wrong, and half a cleanup is not worth the user's words — throw,
    // and the caller delivers the raw transcript instead.
    if (stopReason === "maxTokens") throw cleanupError("CLEANUP_RUNAWAY");
    return (responseText || "").trim();
  }, operationId);
}

// Voice commands (#344). A draft or rewrite is not bounded by its input, so it
// has its own request type and budget: the caller states the output cap
// (maxTokens) and the context is grown to hold the whole turn plus that cap,
// or the turn is refused. A cap hit or an empty reply is an error here, never
// a partial result: half a rewrite is not something to paste over a selection.
// The grown context stays until the next clean, whose loadCleanup/
// fitCleanupContext brings it back to the size dictation wants.
/**
 * @param {number} turnTokens
 * @param {number} maxTokens
 */
async function fitTransformContext(turnTokens, maxTokens) {
  if (!llamaModel || !llamaContext) return;
  const need = transformContextNeed(turnTokens, maxTokens);
  const available = llamaContext.contextSize;
  if (need <= available) return;
  let wanted = Math.max(CLEAN_CONTEXT_MIN, 2 ** Math.ceil(Math.log2(need)));
  const trained = llamaModel.trainContextSize;
  const ceiling =
    Number.isFinite(trained) && trained > 0
      ? Math.min(CLEAN_CONTEXT_MAX, 2 ** Math.floor(Math.log2(trained)))
      : CLEAN_CONTEXT_MAX;
  wanted = Math.min(wanted, Math.max(ceiling, available));
  if (need > wanted) {
    throw new Error(
      `This text is too long for the local model to handle in one pass (needs ~${need} tokens of context, have ${wanted})`
    );
  }
  const floor = cleanupContextSize;
  try {
    await rebuildCleanupContext(wanted);
  } catch (err) {
    console.error(
      `[engine-worker] command context of ${wanted} tokens failed (${/** @type {Error} */ (err).message}); keeping ${floor}`
    );
    try {
      await rebuildCleanupContext(floor);
    } catch (floorErr) {
      await disposeCleanup();
      throw new Error(`Could not rebuild the model context (${/** @type {Error} */ (floorErr).message})`);
    }
    throw new Error("Not enough memory for the local model to handle this much text");
  }
}

/**
 * @param {{
 *   model: CleanupModel,
 *   operationId?: OperationId,
 *   turn: string,
 *   maxTokens: number,
 *   sampling?: CleanupSampling,
 * }} args
 */
async function transform({ model, operationId, turn, maxTokens, sampling }) {
  return queuedCleanupOp(async (signal) => {
    await loadCleanup(model);
    if (signal.aborted) throw cancelledError();
    let turnTokens;
    try {
      turnTokens = /** @type {LlamaModel} */ (llamaModel).tokenize(turn).length;
    } catch {
      turnTokens = Math.ceil(turn.length / 2);
    }
    await fitTransformContext(turnTokens, maxTokens);
    if (signal.aborted) throw cancelledError();
    const mod = await getLlamaModule();
    const session = freshSession(mod);
    const { responseText, stopReason } = await session.promptWithMeta(turn, {
      ...cleanupSamplingOptions(sampling),
      signal,
      maxTokens,
    });
    if (stopReason === "maxTokens") throw transformError("TRANSFORM_TRUNCATED");
    const text = responseText || "";
    if (!text.trim()) throw transformError("TRANSFORM_EMPTY");
    return text;
  }, operationId);
}

// Prefill-ahead: evaluate a known prompt prefix (static instructions, plus the
// already-committed transcript when available) into the context without
// generating anything, so the next clean() starts generating almost
// immediately. Cancellable and best-effort like the live-preview cleans.
/** @param {{ model: CleanupModel, text?: string, systemPrompt?: string, outputRatio?: number }} args */
async function primeCleanup({ model, text, systemPrompt, outputRatio }) {
  return queuedCleanupOp(async (signal) => {
    await loadCleanup(model);
    if (signal.aborted) throw cancelledError();
    // Sized as clean() will size it, so the primed state survives to the turn.
    if (systemPrompt !== undefined) await fitCleanupContext(model, systemPrompt, outputRatio);
    if (signal.aborted) throw cancelledError();
    const mod = await getLlamaModule();
    const session = freshSession(mod);
    await session.preloadPrompt(text || "", { signal });
    return { primed: true };
  });
}

async function disposeCleanup() {
  try {
    if (llamaSession?.dispose) llamaSession.dispose();
    if (llamaContext?.dispose) await llamaContext.dispose();
    if (llamaModel?.dispose) await llamaModel.dispose();
  } catch {
    // Best effort; we're tearing down anyway.
  }
  llamaSession = null;
  llamaContext = null;
  if (cleanupModelPath) port.postMessage({ loadedModel: null });
  llamaModel = null;
  cleanupModelPath = null;
  cleanupContextSize = 0;
  cleanupGrowFailedAt = 0;
}

// Drop the recognizer ahead of loading a different STT model. This does NOT
// reclaim its memory: sherpa-onnx-node's OfflineRecognizer exposes no explicit
// free(), so its native memory waits on a finalizer that an idle worker never
// runs. That is why idle eviction exits the whole worker instead (see
// unloadIdle in ./index.js); here the replacement model is loaded immediately
// after, so the process is about to be busy either way.
async function disposeStt() {
  if (recognizer) port.postMessage({ loadedModel: null });
  recognizer = null;
  sttModelId = null;
  sttRuntime = null;
  sttKind = null;
}

/* ---------------- dispatch ---------------- */

// Module-load smoke check: require/import both native addons without touching
// any model files, so CI can prove the prebuilt .node binaries link against the
// current Electron's ABI (a major Electron bump moves the N-API/V8 surface).
// Returns which engines loaded rather than throwing, so the smoke caller can
// assert on both regardless of which one breaks.
async function loadcheck() {
  /** @type {{ stt?: boolean, sttError?: string, cleanup?: boolean, cleanupError?: string }} */
  const engines = {};
  try {
    require("sherpa-onnx-node");
    engines.stt = true;
  } catch (err) {
    engines.stt = false;
    engines.sttError = String(/** @type {Error | undefined} */ (err)?.message || err);
  }
  try {
    const { getLlama } = await import("node-llama-cpp");
    // Import alone only loads JS. Initialize the shipped native backend,
    // without downloading or building a replacement that masks missing files.
    // Apple Silicon prebuilts use Metal; Linux/Windows ship a CPU build, and
    // any other host falls back to CPU.
    const gpu = process.platform === "darwin" && process.arch === "arm64" ? "metal" : false;
    const check = await getLlama({ gpu, build: "never", skipDownload: true });
    await check.dispose();
    engines.cleanup = true;
  } catch (err) {
    engines.cleanup = false;
    engines.cleanupError = String(/** @type {Error | undefined} */ (err)?.message || err);
  }
  return engines;
}

// Where the cleanup model lives, for the Settings statistics. Read-only and
// off the cleanup queue: it only reads getters llama.cpp filled in at load, so
// it answers even while a generation runs (that work is on native threads).
// gpuLayers against totalLayers is the real answer to "VRAM or RAM": the load
// silently retries on CPU when the GPU can't fit the model. The VRAM figures
// are the whole device's, every other app included.
async function memoryState() {
  if (!llama || !llamaModel) return null;
  const model = llamaModel;
  let totalLayers = null;
  try {
    totalLayers = model.fileInsights.totalLayers;
  } catch {
    // unreadable insights only cost the layer total
  }
  let vram = null;
  if (llama.gpu) {
    try {
      const state = await llama.getVramState();
      if (state.total > 0) vram = { used: state.used, total: state.total, unified: state.unifiedSize > 0 };
    } catch {
      // a GPU that can't report its memory leaves the figure out
    }
  }
  return {
    backend: llama.gpu || null,
    gpuLayers: Number.isFinite(model.gpuLayers) ? model.gpuLayers : null,
    totalLayers: Number.isFinite(totalLayers) ? totalLayers : null,
    modelBytes: Number.isFinite(model.size) ? model.size : null,
    vram,
  };
}

const HANDLERS = {
  ping: async () => ({ pong: true }),
  memory: memoryState,
  loadcheck,
  "load-stt": loadStt,
  transcribe,
  "load-cleanup": (/** @type {CleanupModel} */ args) => queuedCleanupOp(() => loadCleanup(args), undefined, false),
  clean,
  transform,
  "prime-cleanup": primeCleanup,
  "cancel-clean": cancelClean,
};

port.on("message", (event) => {
  const { id, type, ...args } = event.data || {};
  const handler = HANDLERS[/** @type {keyof typeof HANDLERS} */ (type)];
  if (!handler) {
    port.postMessage({ id, ok: false, error: `Unknown request: ${type}` });
    return;
  }
  const result = handler(args, makeProgressEmitter(id));
  const stopHeartbeat = startHeartbeat(id);
  reply(id, Promise.resolve(result).finally(stopHeartbeat));
});
