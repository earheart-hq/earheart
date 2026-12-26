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
 *   onLevel:(n:number)=>void, onReady:()=>void, onEnd:(samples:Float32Array | null, sound:boolean)=>void,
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
  let sound = false;
  let paused = false;
  let stopped = false;
  let closed = false;
  let timer = 0;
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
    node.port.postMessage("stop");
    timer = setTimeout(finish, 400);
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
      if (paused || !data.samples) return;
      sound ||= data.rms > 0.008;
      onLevel(Math.min(1, data.rms * 7));
      if (buffer) {
        const part = data.samples.subarray(0, LIMIT - length);
        buffer.set(part, length);
        length += part.length;
        if (length >= LIMIT) stop();
      }
    };
    context.createMediaStreamSource(stream).connect(node);
    node.connect(context.destination);
    timer = setTimeout(stop, practice ? 30000 : 4500);
    onReady();
  }
  function togglePause() {
    paused = !paused;
    stream?.getAudioTracks().forEach((track) => {
      track.enabled = !paused;
    });
    if (paused) onLevel(0);
    return paused;
  }
  return { start, stop, togglePause };
}

/** @type {{controller:AbortController, recorder: ReturnType<typeof capture>, practice:boolean, ready:boolean} | null} */
let session = null;
let lastTap = -Infinity;
function resetTake() {
  $("record").textContent = i18n.t("wizard.practiceStart");
  $("record").hidden = false;
  $("record").disabled = false;
  $("pause").hidden = true;
  $("discard").hidden = true;
  $("practice-level").hidden = true;
  $("practice-result").textContent = "";
  $("practice-status").textContent = "";
}
export function stopCheck() {
  lastTap = -Infinity;
  if (session) {
    session.controller.abort();
    if (session.practice) earheart.send("wizard:cancel-practice");
    else $("mic-hint").textContent = i18n.t("wizard.micInfo");
    session = null;
  }
  $("test-mic").textContent = i18n.t("wizard.test");
  $("mic-level").hidden = true;
  resetTake();
}

/** @param {()=>IpcSettings} settings
 * @param {()=>boolean} inPractice
 * @param {()=>void} refreshDevices */
export function wireAudio(settings, inPractice, refreshDevices) {
  function discard() {
    stopCheck();
    $("record").focus();
  }
  /** @param {boolean} practice */
  function toggle(practice) {
    if (session) {
      if (session.ready) session.recorder.stop();
      else if (!practice) stopCheck();
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const cfg = settings();
    const message = practice ? $("practice-status") : $("mic-hint");
    const level = practice ? $("practice-level") : $("mic-level");
    if (practice) {
      resetTake();
      $("record").disabled = true;
      $("discard").hidden = false;
    } else $("test-mic").textContent = i18n.t("wizard.stop");
    message.textContent = i18n.t("wizard.checking");
    /** @param {string} result */
    function complete(result) {
      if (signal.aborted) return;
      session = null;
      level.hidden = true;
      if (practice) {
        $("pause").hidden = true;
        $("record").hidden = false;
        $("record").disabled = false;
        $("record").textContent = i18n.t("wizard.tryAgain");
      } else $("test-mic").textContent = i18n.t("wizard.test");
      message.textContent = result;
    }
    const recorder = capture({
      audio: cfg.audio,
      practice,
      signal,
      onReady() {
        if (!session || signal.aborted) return;
        session.ready = true;
        message.textContent = practice ? i18n.t("wizard.listening") : i18n.t("wizard.levelTest");
        level.hidden = false;
        if (practice) {
          $("pause").hidden = false;
          $("pause").textContent = i18n.t("wizard.pause");
          $("record").textContent = i18n.t("wizard.stop");
          $("record").disabled = false;
        } else refreshDevices();
      },
      onLevel(value) {
        level.value = value;
      },
      onLost() {
        complete(i18n.t("wizard.lost"));
      },
      async onEnd(samples, sound) {
        if (!session || signal.aborted) return;
        if (!sound) return complete(i18n.t("wizard.silence"));
        if (!samples) return complete(i18n.t("wizard.detected"));
        session.ready = false;
        level.hidden = true;
        $("pause").hidden = true;
        $("record").hidden = true;
        message.textContent = i18n.t("wizard.processing");
        try {
          const result = await earheart.invoke("wizard:practice", samples);
          if (signal.aborted) return;
          if ("error" in result) return complete(i18n.t("wizard.practiceFailure"));
          if (!result.text.trim()) return complete(i18n.t("wizard.silence"));
          $("practice-result").textContent = result.text;
          complete(cfg.cleanup.enabled && !result.cleaned ? i18n.t("wizard.rawPractice") : i18n.t("wizard.transcript"));
        } catch {
          complete(i18n.t("wizard.practiceFailure"));
        }
      },
    });
    session = { controller, recorder, practice, ready: false };
    recorder.start().catch((err) => {
      if (signal.aborted) return;
      complete(err?.name === "NotAllowedError" ? i18n.t("wizard.denied") : i18n.t("wizard.lost"));
      controller.abort();
    });
  }
  $("record").addEventListener("click", () => toggle(true));
  $("discard").addEventListener("click", discard);
  $("pause").addEventListener("click", () => {
    if (!session?.ready) return;
    const paused = session.recorder.togglePause();
    $("pause").textContent = paused ? i18n.t("wizard.resume") : i18n.t("wizard.pause");
    $("practice-status").textContent = paused ? i18n.t("wizard.paused") : i18n.t("wizard.listening");
  });
  $("test-mic").addEventListener("click", () => toggle(false));
  for (const input of [$("mic-device"), $("mic-auto"), $("mic-bluetooth"), $("mic-virtual")]) {
    input.addEventListener("change", () => {
      stopCheck();
      $("mic-hint").textContent = i18n.t("wizard.micInfo");
    });
  }
  earheart.on("wizard:toggle", (force) => {
    if (!inPractice() || !document.hasFocus()) return;
    const cfg = settings();
    if (!session && !force && cfg.activationMode === "double-tap") {
      const now = performance.now();
      if (now - lastTap > cfg.doubleTapWindowMs) {
        lastTap = now;
        return;
      }
    }
    lastTap = -Infinity;
    toggle(true);
  });
  window.addEventListener("blur", () => {
    if (session) stopCheck();
    lastTap = -Infinity;
  });
  window.addEventListener("pagehide", stopCheck);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopCheck();
  });
}
