// Private practice uses the real record shortcut, overlay meter and local
// engines. Only this window receives the result. It never simulates a paste.
import { $ } from "./dom.js";
import { capture } from "./wizard-audio.js";
import { example, instructions } from "./wizard-examples.js";

const messages = {
  inactive: ["wizard.practiceInactive"],
  loading: ["wizard.loadingSpeech", "wizard.waitSpeech"],
  downloading: ["wizard.downloadingSpeech", "wizard.practiceDownloading"],
  unavailable: ["wizard.practiceUnavailable", "wizard.practiceCheckFailed"],
  missing: ["wizard.speechMissing", "wizard.practiceMissing"],
  loadFailed: ["wizard.speechFailed", "wizard.practiceLoadFailed"],
  localOnly: ["wizard.practiceUnavailable", "wizard.practiceLocalOnly"],
  changed: ["wizard.practiceUnavailable", "wizard.practiceChanged"],
  ready: ["wizard.ready"],
  starting: ["overlay.startingMic", "wizard.checking"],
  recording: ["overlay.listening"],
  transcribing: ["overlay.transcribing", "wizard.processing"],
  retrying: ["wizard.retrySpeech", "wizard.processing"],
  cleaning: ["overlay.cleaning", "wizard.waitCleanup"],
  done: ["wizard.practiceDone"],
  silence: ["wizard.tryAgain", "wizard.silence"],
  lost: ["wizard.tryAgain", "wizard.lost"],
  denied: ["wizard.tryAgain", "wizard.denied"],
  decodeFailed: ["wizard.practiceFailed", "wizard.practiceFailure"],
};
/** @typedef {keyof typeof messages} State */

/**
 * @param {()=>IpcSettings} settings
 * @param {()=>boolean} inPractice
 * @param {(kind:string, modelId:string)=>{phase:string, received:number, total?:number|null}} transfer
 */
export function wirePractice(settings, inPractice, transfer) {
  /** @type {State} */
  let state = "inactive";
  /** @type {AbortController | null} */
  let operation = null;
  /** @type {ReturnType<typeof capture> | null} */
  let recorder = null;
  /** @type {ReturnType<typeof createDoubleTap> | null} */
  let taps = null;
  let clock = 0;
  let speechId = "";
  let cleanupId = "";
  let cleanupReady = false;
  let speechChanges = 0;
  let raw = false;
  const focused = () => inPractice() && document.hasFocus() && !document.hidden;
  const canToggle = () => ["ready", "recording", "done", "silence", "lost", "denied", "decodeFailed"].includes(state);

  function resetShortcut() {
    taps?.dispose();
    taps = null;
  }

  function renderModels() {
    const speech = state === "downloading";
    const model = speech ? speechId : state === "loading" ? "" : cleanupId;
    const t = model && transfer(speech ? "stt" : "cleanup", model);
    const downloading = t && t.phase === "downloading";
    $("practice-model").hidden = !t || (!downloading && (speech || cleanupReady));
    if ($("practice-model").hidden || !t) return;
    const label = i18n.t(speech ? "wizard.speechShort" : "wizard.optional");
    $("practice-progress").textContent = downloading ? `${label} · ${ModelProgress.label(t)}` : label;
    const bar = $("practice-download");
    bar.hidden = !downloading;
    if (t.total) bar.value = ModelProgress.fraction(t);
    else bar.removeAttribute("value");
    $("practice-model-hint").textContent = speech
      ? ""
      : i18n.t(downloading ? "wizard.practiceCleanupDownloading" : "wizard.practiceCleanupMissing");
  }

  function render() {
    const [status, detail] = messages[state];
    const problem = ["missing", "loadFailed", "localOnly", "changed", "unavailable", "decodeFailed"].includes(state);
    $("take").dataset.state = state;
    $("take").toggleAttribute("data-problem", problem);
    $("practice-status").textContent = i18n.t(status);
    $("practice-detail").textContent = detail ? i18n.t(detail) : "";
    $("practice-actions").hidden = !problem;
    $("practice-retry").hidden = state === "localOnly";
    $("practice-label").textContent = i18n.t(raw ? "wizard.rawPractice" : "wizard.transcript");
    $("practice-placeholder").hidden = Boolean($("practice-result").textContent);
    $("after-setup").hidden = !$("practice-placeholder").hidden;
    $("practice-phrase").textContent = i18n.t("wizard.trySaying", { example: example().verbatim });
    $("practice-hint").hidden = !canToggle();
    if (canToggle()) instructions($("practice-hint"), settings(), true, state === "recording");
    renderModels();
  }
  /** @param {State} next */
  function show(next) {
    state = next;
    render();
  }

  function stopMeter() {
    clearInterval(clock);
    SpeechMeter.stop();
    SpeechMeter.reset();
  }
  function leave() {
    resetShortcut();
    if (operation) {
      operation.abort();
      earheart.send("wizard:cancel-practice");
    }
    operation = null;
    recorder = null;
    if (state !== "inactive") stopMeter();
    state = "inactive";
    $("practice-result").textContent = "";
    $("practice-time").textContent = "0:00";
    raw = false;
    cleanupId = "";
  }

  // Check again on an intentional start. The user can change providers,
  // unload a model or remove its files in Settings while this page is open.
  // A shortcut during warm-up is ignored, never queued to open the mic later.
  /** @param {"enter"|"start"|"failure"} [intent] */
  async function prepare(intent = "enter") {
    if (!inPractice() || operation) return;
    if (!focused()) return show("inactive");
    if (intent !== "start") resetShortcut();
    const controller = new AbortController();
    operation = controller;
    const { signal } = controller;
    const changes = speechChanges;
    // A warm model answers immediately. If it needs reloading after idle,
    // return to Ready and require a fresh shortcut once the wait is over.
    const deadline = performance.now() + 500;
    let timeout;
    if (intent === "start") {
      timeout = setTimeout(() => {
        if (!signal.aborted) show("loading");
      }, 500);
    } else show("loading");
    const result = await earheart.invoke("wizard:prepare-practice").catch(() => null);
    clearTimeout(timeout);
    if (signal.aborted) return;
    operation = null;
    if (!focused()) return show("inactive");
    if (!result || "error" in result || result.state === "inactive") return show("unavailable");
    if ("modelId" in result) speechId = result.modelId;
    if (changes !== speechChanges) return prepare();
    if (result.state !== "ready") {
      cleanupId = "";
      return show(result.state);
    }
    cleanupId = result.cleanupId || "";
    cleanupReady = result.cleanupReady;
    if (intent === "failure") return show("decodeFailed");
    if (intent !== "start" || performance.now() >= deadline) return show("ready");
    record(controller);
  }

  /** @param {AbortController} controller */
  function record(controller) {
    const { signal } = controller;
    operation = controller;
    raw = false;
    $("practice-result").textContent = "";
    $("practice-time").textContent = "0:00";
    show("starting");
    /** @param {State} next */
    function finish(next) {
      recorder = null;
      operation = null;
      stopMeter();
      show(next);
    }
    let level = 0;
    recorder = capture({
      audio: settings().audio,
      practice: true,
      signal,
      onReady() {
        show("recording");
        SpeechMeter.start(() => level);
        const start = performance.now();
        clock = window.setInterval(() => {
          const seconds = Math.min(30, Math.floor((performance.now() - start) / 1000));
          $("practice-time").textContent = `0:${String(seconds).padStart(2, "0")}`;
        }, 250);
      },
      onLevel(_, rms) {
        level = rms;
      },
      onLost: () => finish("lost"),
      async onEnd(samples, sound) {
        if (signal.aborted) return;
        if (!samples || !sound) return finish("silence");
        recorder = null;
        stopMeter();
        show("transcribing");
        const result = await earheart.invoke("wizard:practice", samples).catch(() => null);
        if (signal.aborted) return;
        if (!result || "error" in result) {
          operation = null;
          return prepare("failure");
        }
        if (!result.text.trim()) return finish("silence");
        raw = Boolean(cleanupId) && !result.cleaned;
        $("practice-result").textContent = result.text;
        finish("done");
      },
    });
    recorder.start().catch((err) => {
      if (signal.aborted) return;
      controller.abort();
      finish(err?.name === "NotAllowedError" ? "denied" : "lost");
    });
  }

  function stop() {
    if (state === "recording") recorder?.stop();
  }
  earheart.on("wizard:practice-stage", (stage) => {
    if (operation && (state === "transcribing" || state === "retrying")) show(stage);
  });
  earheart.on("wizard:toggle", (force) => {
    if (!focused()) return;
    if (operation && state !== "recording") return;
    if (!canToggle()) return;
    if (force || settings().activationMode !== "double-tap") {
      resetShortcut();
      return state === "recording" ? stop() : prepare("start");
    }
    taps ??= createDoubleTap({
      getState: () => (recorder ? "recording" : "idle"),
      windowMs: () => settings().doubleTapWindowMs,
      now: () => performance.now(),
      start: () => {
        if (focused()) void prepare("start");
      },
      stop,
    });
    taps.press();
  });
  $("practice-retry").addEventListener("click", () => prepare());
  function blur() {
    if (operation) {
      leave();
      if (inPractice()) render();
    } else resetShortcut();
  }
  function focus() {
    if (focused() && state === "inactive") void prepare();
  }
  window.addEventListener("blur", blur);
  window.addEventListener("focus", focus);
  window.addEventListener("pagehide", leave);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) blur();
    else focus();
  });
  /** @param {string} kind @param {string} id @param {boolean} [done] */
  function modelChanged(kind, id, done) {
    if (!inPractice()) return;
    if (kind === "stt" && (!speechId || id === speechId)) {
      if (done !== undefined) {
        speechChanges++;
        if (!operation) void prepare();
      } else if (!operation) {
        resetShortcut();
        show("downloading");
      }
    }
    if (kind === "cleanup" && id === cleanupId) {
      cleanupReady = done === true;
      renderModels();
    }
  }
  return { enter: () => prepare(), leave, render, modelChanged };
}
