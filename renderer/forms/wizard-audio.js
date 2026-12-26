// Input checks only meter the stream. Practice sends at most 30 seconds to
// its own local IPC handler, without starting an ordinary dictation session.
import { $ } from "./dom.js";

const RATE = 16000;
const LIMIT = 30 * RATE;

/** @param {IpcSettings["audio"]} audio */
async function chooseInput(audio) {
  if (audio.micMode !== "auto") return audio.deviceId;
  const [devices, classes] = await Promise.all([
    navigator.mediaDevices.enumerateDevices().catch(() => []),
    earheart.invoke("mics:classes").catch(() => null),
  ]);
  return resolveMicrophone({
    mode: audio.micMode,
    savedId: audio.deviceId,
    includeBluetooth: audio.micIncludeBluetooth,
    includeVirtual: audio.micIncludeVirtual,
    devices,
    records: classes?.records || [],
  }).deviceId;
}

/** @typedef {{audio:IpcSettings["audio"], practice:boolean, signal:AbortSignal,
 *   onLevel:(n:number, rms:number)=>void, onReady:()=>void, onEnd:(samples:Float32Array | null, sound:boolean)=>void,
 *   onLost:()=>void}} CheckOptions */
/** @param {CheckOptions} options */
export function capture({ audio, practice, signal, onLevel, onReady, onEnd, onLost }) {
  /** @type {MediaStream | undefined} */
  let stream;
  /** @type {AudioContext | undefined} */
  let context;
  /** @type {AudioWorkletNode | undefined} */
  let node;
  let length = 0;
  let heardBatch = false;
  let sound = false;
  let stopped = false;
  let closed = false;
  let timer = 0;
  const durationMs = practice ? (LIMIT * 1000) / RATE : 4500;
  // Never accumulate audio in the input check.
  const buffer = practice ? new Float32Array(LIMIT) : null;
  function release() {
    clearTimeout(timer);
    stream?.getTracks().forEach((track) => {
      track.stop();
    });
    node?.port.close();
    if (context && !closed) void context.close();
    closed = true;
    signal.removeEventListener("abort", release);
  }
  function finish() {
    if (closed) return;
    release();
    onEnd(buffer?.slice(0, length) ?? null, sound);
  }
  function stop() {
    if (stopped || closed) return;
    stopped = true;
    if (!node || !practice) return finish();
    clearTimeout(timer);
    timer = setTimeout(finish, 400);
    node.port.postMessage("stop");
  }
  async function start() {
    signal.addEventListener("abort", release, { once: true });
    const id = await chooseInput(audio);
    if (closed) return;
    stream = await navigator.mediaDevices.getUserMedia({ audio: microphoneConstraints(id) });
    // The OS prompt can resolve after Back, Cancel or blur.
    if (closed) return release();
    for (const track of stream.getAudioTracks())
      track.addEventListener("ended", () => {
        if (!closed) {
          release();
          onLost();
        }
      });
    context = new AudioContext({ sampleRate: RATE });
    await context.audioWorklet.addModule("recorder-worklet.js");
    if (closed) return;
    await context.resume();
    if (closed) return;
    node = new AudioWorkletNode(context, "recorder");
    node.port.onmessage = ({ data }) => {
      if (closed) return;
      if (data.flushed) return finish();
      if (!data.samples) return;
      if (!heardBatch && !stopped) {
        heardBatch = true;
        clearTimeout(timer);
        timer = setTimeout(stop, durationMs);
        onReady();
      }
      sound ||= data.rms > 0.008;
      onLevel(Math.min(1, data.rms * 7), data.rms);
      if (buffer) {
        const part = data.samples.subarray(0, LIMIT - length);
        buffer.set(part, length);
        length += part.length;
        if (length >= LIMIT) stop();
      }
    };
    context.createMediaStreamSource(stream).connect(node);
    node.connect(context.destination);
    // A connected device may never deliver samples. Like the real overlay,
    // show Listening and start the clock only when the worklet sends audio.
    timer = setTimeout(() => {
      release();
      onLost();
    }, 5000);
  }
  return { start, stop };
}

/** A level check never sends audio to main.
 * @param {()=>IpcSettings} settings
 * @param {()=>void} refreshDevices */
export function wireMicrophone(settings, refreshDevices) {
  /** @type {AbortController | null} */
  let check = null;
  let endCheck = stop;
  function reset() {
    check = null;
    endCheck = stop;
    $("test-mic").textContent = i18n.t("wizard.test");
    $("mic-level").hidden = true;
  }
  function stop() {
    if (!check) return;
    check.abort();
    $("mic-hint").textContent = i18n.t("wizard.micInfo");
    reset();
  }
  $("test-mic").addEventListener("click", () => {
    if (check) return endCheck();
    const controller = new AbortController();
    check = controller;
    const { signal } = controller;
    $("test-mic").textContent = i18n.t("wizard.stop");
    $("mic-hint").textContent = i18n.t("wizard.checking");
    /** @param {string} key */
    function finish(key) {
      if (signal.aborted) return;
      $("mic-hint").textContent = i18n.t(key);
      reset();
    }
    const recorder = capture({
      audio: settings().audio,
      practice: false,
      signal,
      onReady() {
        endCheck = recorder.stop;
        $("mic-hint").textContent = i18n.t("wizard.levelTest");
        $("mic-level").hidden = false;
        refreshDevices();
      },
      onLevel(value) {
        $("mic-level").value = value;
      },
      onLost: () => finish("wizard.lost"),
      onEnd: (_, sound) => finish(sound ? "wizard.detected" : "wizard.silence"),
    });
    recorder.start().catch((err) => {
      if (signal.aborted) return;
      finish(err?.name === "NotAllowedError" ? "wizard.denied" : "wizard.lost");
      controller.abort();
    });
  });
  for (const input of [$("mic-device"), $("mic-auto"), $("mic-bluetooth"), $("mic-virtual")]) {
    input.addEventListener("change", () => {
      stop();
      $("mic-hint").textContent = i18n.t("wizard.micInfo");
    });
  }
  window.addEventListener("blur", stop);
  window.addEventListener("pagehide", stop);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stop();
  });
  return stop;
}
