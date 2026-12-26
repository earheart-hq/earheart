// Drives the real overlay page against Chromium's fake audio capture device
// and verifies the capture/UI sync contract of a dictation session:
//
//   1. The card never claims "Listening…" before audio samples actually flow:
//      the status goes starting -> recording, in that order.
//   2. Capture is aligned with the UI: the WAV delivered on stop covers (at
//      least) everything from the moment "Listening…" appeared, and it is not
//      silence — so no words spoken after the invitation to talk are lost.
//   3. A stop that races mic startup resolves as record:cancelled (nothing was
//      captured, so there is no dictation to transcribe) instead of hanging.
//   4. The shared AudioContext survives across sessions: after a completed
//      dictation AND after a cancel mid-startup, the next session records
//      again (suspend/resume reuse, no stale worklet).
//   5. An unusable max-length cap (e.g. -5 s) falls back to the default
//      instead of stopping the take the moment it goes live.
//   6. The discard hotkey's push (record:discard) does what the ✕ key does in
//      every phase, and the ✕ key's tooltip names the hotkey.
//   7. Record cues (#341): none by default; with sounds on, the start cue
//      plays on the first samples and the take begins after its last frame,
//      a failed start plays only the error cue, and a cue that cannot play
//      never costs the take.
//
// Run under Electron:
//
//   xvfb-run -a npx electron scripts/overlay-smoke.js --no-sandbox   # Linux
//   npx electron scripts/overlay-smoke.js                            # macOS/Win

const { app, ipcMain, session, nativeTheme } = require("electron");
// A throwaway profile, set before main/ loads: the overlay reads settings
// (its saved position among them), and a contributor's own profile must
// neither steer the run nor be written by it (#295).
const { isolateProfile, assertIsolated } = require("./demo-profile");
const profile = isolateProfile(app, { prefix: "earheart-overlay-smoke-" });
const { installDemoDocks, notchLayoutIssues } = require("./demo-notch");
const { setNotch, setTaskbar } = installDemoDocks();
const windows = require("../main/windows");
// The overlay's drag and resize handlers, as main.js registers them.
windows.init();
const { waitForLoad } = require("./wait-for-load");
const { checkWindowLock } = require("./window-lock-smoke");
const { installPermissionHandler } = require("../main/window-guard");
const { wavToFloat32, wavDurationSec } = require("../main/util/wav");

// The fake device makes getUserMedia succeed without hardware and produces a
// tone, so captured WAVs contain real, non-silent samples deterministically.
app.commandLine.appendSwitch("use-fake-device-for-media-stream");
app.commandLine.appendSwitch("use-fake-ui-for-media-stream");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// How far the delivered WAV may fall short of the wall-clock window it should
// cover. The gap is audio-thread scheduling: the worklet posts 128-sample
// quanta (8ms at 16kHz), and the last few can still be in flight when stop
// lands. 150ms (~19 quanta) is the real contract — a capture path that drops
// audio misses by far more than this.
//
// macOS CI runners are the exception: they are shared and their audio thread
// gets descheduled hard enough to lose ~230ms of a 1.2s window (observed on
// GitHub Actions macos-latest, PR #56), which trips a 150ms bound on a build
// with nothing wrong with it. Give darwin 350ms — still ~1.5x the worst
// shortfall we've measured, and still nowhere near what a broken capture path
// would produce. Widened only where the flake lives: the other duration bounds
// in this file already carry 200-250ms of slack.
const WAV_LAG_ALLOWANCE_SEC = process.platform === "darwin" ? 0.35 : 0.15;

// How long a take whose audio must be non-silent is held. Chromium's fake
// capture device is digital silence with a short beep every 500 ms, and the
// first beep of a freshly opened stream lands ~530 ms in (measured 522–532 ms
// across takes). A take held ~500-600 ms holds that beep by a few ms or
// not at all — its "not silence" check then fails on a working capture path
// (#341: a 0.54 s take came back rms=0.0000). 1.2 s always holds two beeps.
const SIGNAL_HOLD_MS = 1200;

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok });
  const suffix = detail ? ` (${detail})` : "";
  console.log(`[overlay-smoke] ${ok ? "ok  " : "FAIL"} ${name}${suffix}`);
}

// Any record:error is a failure: the fake device always delivers, so a mic
// error here means the session plumbing broke. Collected so waitForStatus can
// surface the real diagnostic instead of an opaque status timeout.
const micErrors = [];

// Both palettes' accent as the overlay computes it ("rgb(r, g, b)"), read from
// tokens.css so the check follows the palette rather than a copy of it.
const { readPalettes, parseColor, ratio, TEXT, UI } = require("./theme-contrast");
const ACCENT = (() => {
  const p = readPalettes();
  const rgb = (v) => {
    const { r, g, b } = parseColor(v);
    return `rgb(${r}, ${g}, ${b})`;
  };
  return { dark: rgb(p.dark.get("--accent")), light: rgb(p.light.get("--accent")) };
})();

function waitForMessage(channel, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ipcMain.removeListener(channel, handler);
      reject(new Error(`timed out waiting for ${channel}`));
    }, timeoutMs);
    const handler = (_event, payload) => {
      clearTimeout(timer);
      resolve(payload);
    };
    ipcMain.once(channel, handler);
  });
}

function cardStatus(win) {
  return win.webContents.executeJavaScript(`document.getElementById("card").dataset.status`);
}

// Exercise the real CSS on both sides of each luminance cutoff and on
// saturated taskbar accents. Samples are GDI COLORREFs.
async function checkTaskbarContrast(win) {
  const samples = [
    0x3f3f3f, 0x404040, 0x535353, 0x757575, 0x767676, 0xa0a0a0, 0xcbcbcb, 0xcccccc, 0xff0000, 0x00ff00, 0x0000ff,
  ];
  const failures = [];
  for (const sample of samples) {
    setTaskbar(sample);
    const { ink, ...cues } = await win.webContents.executeJavaScript(`(() => {
      const state = card.dataset.status;
      const ink = getComputedStyle(card).backgroundColor;
      // Resolve color-mix() and any opacity over the actual card fill.
      const ctx = new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true });
      function painted(color, opacity = 1) {
        ctx.globalAlpha = 1;
        ctx.fillStyle = ink;
        ctx.fillRect(0, 0, 1, 1);
        ctx.globalAlpha = opacity;
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 1, 1);
        const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
        return { r, g, b };
      }
      card.dataset.status = "recording";
      card.toggleAttribute("data-cap-warning", true);
      const countdown = painted(getComputedStyle($("timer")).color);
      card.removeAttribute("data-cap-warning");
      const dots = {};
      const indicator = $("status-dot");
      for (const status of ["starting", "recording", "paused", "transcribing", "cleaning", "delivering", "done", "error", "empty"]) {
        card.dataset.status = status;
        for (const animation of indicator.getAnimations()) {
          animation.pause();
          animation.currentTime = animation.effect.getTiming().duration / 2;
        }
        const dot = getComputedStyle(indicator);
        dots[status] = painted(dot.borderTopWidth === "0px" ? dot.backgroundColor : dot.borderTopColor, dot.opacity);
      }
      card.dataset.status = state;
      return { ink, countdown, ...dots };
    })()`);
    const bg = parseColor(ink);
    if (bg.r + (bg.g << 8) + (bg.b << 16) !== sample) failures.push(`unexpected taskbar fill ${ink}`);
    for (const [cue, color] of Object.entries(cues)) {
      const contrast = ratio(color, bg);
      if (contrast < (cue === "countdown" ? TEXT : UI)) failures.push(`${cue} on ${ink} = ${contrast.toFixed(2)}`);
    }
  }
  check("taskbar countdown and status dots meet contrast on tinted fills", !failures.length, failures.join(", "));
}

// Poll `read` until it is truthy, failing by name after `timeoutMs`.
async function waitFor(read, message, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await read())) {
    if (Date.now() > deadline) throw new Error(message);
    await sleep(10);
  }
}

// Poll until the card shows `want`; resolves with the time it was observed.
async function waitForStatus(win, want, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (micErrors.length > 0) {
      throw new Error(`record:error while waiting for "${want}": ${micErrors[0]}`);
    }
    const status = await cardStatus(win);
    if (status === want) return Date.now();
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for status "${want}" (at "${status}")`);
    }
    await sleep(10);
  }
}

// Duration and level of an audio:captured WAV, via the same RIFF parsers the
// main process uses on real dictations.
function wavStats(wav) {
  const buf = Buffer.from(wav);
  const { samples } = wavToFloat32(buf);
  let sum = 0;
  for (const s of samples) sum += s * s;
  return {
    samples: samples.length,
    seconds: wavDurationSec(buf),
    rms: samples.length ? Math.sqrt(sum / samples.length) : 0,
  };
}

const start = (win, sid, deviceId = null, maxSeconds = 30) =>
  win.webContents.send("record:start", {
    sid,
    deviceId,
    maxSeconds,
    livePreview: { enabled: false },
  });

app.whenReady().then(async () => {
  try {
    assertIsolated(app, profile);
    await require("../main/settings").init();
    // Pinned: "system" would follow the runner's desktop theme. The light
    // palette is flipped to explicitly below (#348).
    nativeTheme.themeSource = "dark";
    // The shipped permission policy, so the microphone grant below is proven
    // through the same handler the app installs (main/window-guard.js).
    installPermissionHandler(session.defaultSession);
    // Every capture edge the overlay reports (main/ducking/ follows these).
    const captureEdges = [];
    ipcMain.on("record:capture", (_event, payload) => captureEdges.push(payload));
    ipcMain.on("record:error", (_event, payload) => {
      micErrors.push(payload?.message || "unknown");
      console.error("[overlay-smoke] record:error:", payload?.message);
    });

    // The production overlay window (same flags, preload, throttling config the
    // shipped app runs with) — the same staging approach as scripts/screenshots.js.
    const win = windows.createOverlay();
    await waitForLoad(win.webContents);

    // Show the window the production way: showOverlay() positions it, shows
    // it without focus, and sends overlay:show — which the card answers by
    // adding .visible. This must happen before the wave-clock checks below:
    // a hidden window's frame clock collapses to ~1fps, freezing the
    // requestAnimationFrame loop the waveform is written from.
    windows.showOverlay();
    const visibleDeadline = Date.now() + 5000;
    let cardVisible = false;
    while (!cardVisible && Date.now() < visibleDeadline) {
      cardVisible = await win.webContents.executeJavaScript(
        `document.getElementById("card").classList.contains("visible")`
      );
      if (!cardVisible) await sleep(10);
    }
    check("overlay:show makes the card visible", cardVisible);

    // The window lock: the overlay renders live transcript text, so its
    // bridge must not reach settings, and the page must stay put.
    await checkWindowLock(win, {
      role: "overlay",
      refused: { method: "invoke", channel: "settings:get" },
      allowed: { method: "on", channel: "updates:prompt" },
      check,
    });

    // One snapshot of the key/detail state the CSS+JS contract promises for a
    // given moment; read computed display (never #meter opacity — that is
    // mid-transition whenever it is read synchronously).
    const uiState = () =>
      win.webContents.executeJavaScript(`({
        pauseDisplay: getComputedStyle(document.querySelector("#pause .icon-pause")).display,
        resumeDisplay: getComputedStyle(document.querySelector("#pause .icon-resume")).display,
        ariaPressed: document.getElementById("pause").getAttribute("aria-pressed"),
        dataDetail: document.getElementById("card").hasAttribute("data-detail"),
        detailDisplay: getComputedStyle(document.getElementById("detail-text")).display,
        stopDisabled: document.getElementById("stop").disabled,
        pauseDisabled: document.getElementById("pause").disabled,
        cancelTitle: document.getElementById("cancel").title,
        cancelAria: document.getElementById("cancel").getAttribute("aria-label"),
        detailTitle: document.getElementById("detail-text").title,
        detailText: document.getElementById("detail-text").textContent,
        detailClientHeight: document.getElementById("detail-text").clientHeight,
        detailScrollHeight: document.getElementById("detail-text").scrollHeight,
        detailLines: (() => {
          const range = document.createRange();
          range.selectNodeContents(document.getElementById("detail-text"));
          return new Set([...range.getClientRects()].filter((r) => r.width > 0)
            .map((r) => Math.round(r.top))).size;
        })(),
        detailWidth: document.getElementById("detail-text").clientWidth,
        detailTextWidth: (() => {
          const detail = document.getElementById("detail-text");
          const probe = document.createElement("span");
          probe.style.cssText = "position:absolute;visibility:hidden;white-space:nowrap";
          probe.style.font = getComputedStyle(detail).font;
          probe.textContent = detail.textContent;
          document.body.appendChild(probe);
          const w = probe.getBoundingClientRect().width;
          probe.remove();
          return Math.round(w * 10) / 10;
        })(),
      })`);

    // A fixed notice must show whole in the 32px strip: at most two 16px
    // lines. Line count alone only proves it for this machine's fonts: CI's
    // Linux fallback font (DejaVu Sans) sets text ~8% wider and leaves a
    // narrower strip, and wrapped the old mic notice to three lines there
    // (#250). So also require headroom:
    // the text's one-line width within 1.6x the line width, i.e. two lines
    // minus the slack word wrapping can leave at a line end.
    const TWO_LINE_BUDGET = 1.6;
    const fitsTwoLines = (ui) =>
      ui.detailLines <= 2 &&
      ui.detailScrollHeight <= ui.detailClientHeight &&
      ui.detailTextWidth <= TWO_LINE_BUDGET * ui.detailWidth;
    const fitDetail = (ui) =>
      `lines=${ui.detailLines} text=${ui.detailTextWidth}px line=${ui.detailWidth}px ` +
      `ratio=${(ui.detailTextWidth / ui.detailWidth).toFixed(2)} (budget ${TWO_LINE_BUDGET}) ` +
      `scroll=${ui.detailScrollHeight}/${ui.detailClientHeight}`;

    // Deterministic control of device errors and delayed streams for race coverage.
    await win.webContents.executeJavaScript(`(() => {
      const media = navigator.mediaDevices;
      const original = media.getUserMedia.bind(media);
      const state = { calls: [], streams: [], failSaved: false, failDefault: false, deferred: null };
      media.getUserMedia = (constraints) => {
        state.calls.push(constraints.audio.deviceId?.exact || "default");
        if (state.deferred) {
          const pending = state.deferred;
          state.deferred = null;
          return pending.promise.then((stream) => { state.streams.push(stream); return stream; });
        }
        if (state.failDefault && !constraints.audio.deviceId?.exact) {
          return Promise.reject(Object.assign(new Error("default denied"), { name: "NotAllowedError" }));
        }
        if (state.failSaved && constraints.audio.deviceId?.exact) {
          return Promise.reject(Object.assign(new Error("missing"), { name: "OverconstrainedError", constraint: "deviceId" }));
        }
        return original(constraints).then((stream) => { state.streams.push(stream); return stream; });
      };
      window.__micTest = state;
    })()`);

    // Frames the waveform's rAF loop has drawn: it grows while a take is live
    // and stops once the row comes to rest.
    const waveFrames = () => win.webContents.executeJavaScript("waveFrames");

    // ---- Session 0: missing saved device falls back once, and notice persists ----
    await win.webContents.executeJavaScript("window.__micTest.failSaved = true");
    // A cap well past the overlay's 60 s warning window: with the default
    // 30 s, the first timer tick flips the title to "Stopping soon…", and on a
    // slow runner that tick can land inside the language-change probe below.
    start(win, 90, "missing-saved-device", 600);
    await waitForStatus(win, "recording");
    let fallbackUi = await uiState();
    const fallbackCalls = await win.webContents.executeJavaScript("window.__micTest.calls");
    check(
      "missing saved device retries exactly once with system default",
      JSON.stringify(fallbackCalls) === JSON.stringify(["missing-saved-device", "default"]),
      JSON.stringify(fallbackCalls)
    );
    check(
      "fallback notice is fully visible while recording",
      fallbackUi.detailText.includes("using system default") &&
        fallbackUi.detailScrollHeight <= fallbackUi.detailClientHeight &&
        fitsTwoLines(fallbackUi),
      `${JSON.stringify(fallbackUi.detailText)} ${fitDetail(fallbackUi)}`
    );
    // A UI-language change mid-take re-applies the static markup; the status
    // line and button names the overlay set must survive it.
    const clobberProbe = `(async () => {
      const state = await earheart.invoke("i18n:get").catch(() => ({ locale: i18n.locale, rev: 1e6 }));
      const snap = () => [...document.querySelectorAll("[data-i18n], [data-i18n-attr]")].map((el) => JSON.stringify([
        el.id, el.hasAttribute("data-i18n") ? el.textContent : null,
        ...(el.dataset.i18nAttr || "").split(";").map((p) => p.split(":")[0].trim()).filter(Boolean).map((a) => el.getAttribute(a)),
      ]));
      const before = snap();
      window.__probeRev = Math.max(window.__probeRev || 0, state.rev) + 0.5;
      i18n.apply({ locale: state.locale, rev: window.__probeRev });
      await new Promise((resolve) => setTimeout(resolve, 100));
      const after = snap();
      return before.flatMap((b, i) => (b === after[i] ? [] : [b + " -> " + after[i]]));
    })()`;
    const recordingClobber = await win.webContents.executeJavaScript(clobberProbe, true);
    check(
      "a language change while recording keeps the status and button names",
      recordingClobber.length === 0,
      JSON.stringify(recordingClobber)
    );
    win.webContents.send("record:pause-toggle");
    await waitForStatus(win, "paused");
    const pausedClobber = await win.webContents.executeJavaScript(clobberProbe, true);
    check(
      "a language change while paused keeps the status and button names",
      pausedClobber.length === 0,
      JSON.stringify(pausedClobber)
    );
    fallbackUi = await uiState();
    check(
      "fallback notice remains visible while paused",
      fallbackUi.detailText.includes("using system default"),
      fallbackUi.detailText
    );
    check(
      "fallback notice fits two lines with font headroom while paused",
      fitsTwoLines(fallbackUi),
      fitDetail(fallbackUi)
    );
    win.webContents.send("record:pause-toggle");
    await waitForStatus(win, "recording");
    fallbackUi = await uiState();
    check(
      "fallback notice remains visible after resume",
      fallbackUi.detailText.includes("using system default"),
      fallbackUi.detailText
    );
    const fallbackTrack = await win.webContents.executeJavaScript(
      "window.__micTest.streams.at(-1).getTracks()[0].readyState"
    );
    check("fallback capture owns a live track", fallbackTrack === "live", fallbackTrack);
    const fallbackCapture = waitForMessage("audio:captured");
    win.webContents.send("record:stop");
    await fallbackCapture;
    const stoppedFallbackTrack = await win.webContents.executeJavaScript(
      "window.__micTest.streams.at(-1).getTracks()[0].readyState"
    );
    check("fallback track is stopped after capture teardown", stoppedFallbackTrack === "ended", stoppedFallbackTrack);
    await win.webContents.executeJavaScript("window.__micTest.failSaved = false; window.__micTest.calls = []");
    check(
      "capture edges: live on first samples, off on pause, live on resume (session 90)",
      JSON.stringify(captureEdges.filter((e) => e.sid === 90).map((e) => e.live)) === "[true,false,true]",
      JSON.stringify(captureEdges)
    );

    // A microphone track that ends mid-take (device unplugged) reports not
    // live, and a later resume of that take never claims it is live again.
    captureEdges.length = 0;
    start(win, 89);
    await waitForStatus(win, "recording");
    await win.webContents.executeJavaScript(
      "window.__micTest.streams.at(-1).getAudioTracks()[0].dispatchEvent(new Event('ended'))"
    );
    win.webContents.send("record:pause-toggle");
    await waitForStatus(win, "paused");
    win.webContents.send("record:pause-toggle");
    await waitForStatus(win, "recording");
    check(
      "capture edges: an ended track reports not live and stays so on resume (session 89)",
      JSON.stringify(captureEdges.map((e) => [e.sid, e.live])) === "[[89,true],[89,false],[89,false],[89,false]]",
      JSON.stringify(captureEdges)
    );
    const endedCapture = waitForMessage("audio:captured");
    win.webContents.send("record:stop");
    await endedCapture;

    await win.webContents.executeJavaScript(
      "window.__micTest.failSaved = true; window.__micTest.failDefault = true; window.__micTest.calls = []"
    );
    const retryError = waitForMessage("record:error");
    start(win, 91, "missing-saved-device");
    const retryFailure = await retryError;
    const retryCalls = await win.webContents.executeJavaScript("window.__micTest.calls");
    check(
      "fallback failure reports once without a third attempt",
      retryFailure.sid === 91 && retryCalls.length === 2 && retryCalls[1] === "default",
      JSON.stringify({ sid: retryFailure.sid, calls: retryCalls })
    );
    await win.webContents.executeJavaScript(
      "window.__micTest.failSaved = false; window.__micTest.failDefault = false; window.__micTest.calls = []"
    );
    micErrors.length = 0;

    const deferredSetup = await win.webContents.executeJavaScript(`(() => {
      const state = window.__micTest;
      const prior = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      const gates = [];
      navigator.mediaDevices.getUserMedia = (constraints) => {
        const deviceId = constraints.audio.deviceId?.exact;
        if (deviceId === "slow-old-device" || deviceId === "late-missing-device") {
          let resolve;
          let reject;
          const promise = new Promise((r, j) => { resolve = r; reject = j; });
          gates.push({ promise, resolve, reject });
          state.calls.push(deviceId);
          return promise.then((stream) => { state.streams.push(stream); return stream; });
        }
        return prior(constraints);
      };
      state.deferredGets = gates;
      return true;
    })()`);
    check("stale stream getter installed", deferredSetup);
    start(win, 92, "slow-old-device");
    await sleep(40);
    const pendingReady = await win.webContents.executeJavaScript("window.__micTest.deferredGets.length === 1");
    check("old device request is pending", pendingReady);
    start(win, 93);
    await waitForStatus(win, "recording");
    const staleResult = await win.webContents.executeJavaScript(`(async () => {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      window.__micTest.streams.push(stream);
      window.__micTest.deferredGets[0].resolve(stream);
      await new Promise((r) => setTimeout(r, 100));
      return stream.getTracks()[0].readyState;
    })()`);
    check("late stream from superseded session is stopped", staleResult === "ended", staleResult);
    check("stale completion leaves the current session usable", (await cardStatus(win)) === "recording");
    const staleCapture = waitForMessage("audio:captured");
    win.webContents.send("record:stop");
    await staleCapture;
    await win.webContents.executeJavaScript("window.__micTest.calls = []");

    start(win, 94, "late-missing-device");
    await sleep(40);
    const rejectionPending = await win.webContents.executeJavaScript("window.__micTest.deferredGets.length === 2");
    check("old exact-device rejection is pending", rejectionPending);
    start(win, 95);
    await waitForStatus(win, "recording");
    const errorsBeforeLateReject = micErrors.length;
    await win.webContents.executeJavaScript(`(() => {
      window.__micTest.deferredGets[1].reject(Object.assign(
        new Error("missing"),
        { name: "OverconstrainedError", constraint: "deviceId" }
      ));
    })()`);
    await sleep(100);
    const lateRejectState = await win.webContents.executeJavaScript(`({
      calls: window.__micTest.calls,
      detailText: document.getElementById("detail-text").textContent,
      status: document.getElementById("card").dataset.status,
    })`);
    check(
      "late stale rejection does not retry the default microphone",
      JSON.stringify(lateRejectState.calls) === JSON.stringify(["late-missing-device", "default"]),
      JSON.stringify(lateRejectState.calls)
    );
    check(
      "late stale rejection adds no fallback notice or error to the new session",
      lateRejectState.status === "recording" &&
        lateRejectState.detailText === "" &&
        micErrors.length === errorsBeforeLateReject,
      JSON.stringify({
        status: lateRejectState.status,
        detailText: lateRejectState.detailText,
        newErrors: micErrors.length - errorsBeforeLateReject,
      })
    );
    const currentCapture = waitForMessage("audio:captured");
    win.webContents.send("record:stop");
    const capturedCurrent = await currentCapture;
    check("new session remains usable after the stale rejection", capturedCurrent.sid === 95);
    await win.webContents.executeJavaScript("window.__micTest.calls = []");

    // ---- Route change mid-capture (#339): the mic's track ends, a replacement
    // is opened, and the words from before the loss are still in the WAV.
    start(win, 96);
    await waitForStatus(win, "recording");
    await sleep(700);
    await win.webContents.executeJavaScript(`(() => {
      const track = window.__micTest.streams.at(-1).getTracks()[0];
      track.stop();
      track.dispatchEvent(new Event("ended")); // stop() alone fires no event
    })()`);
    await waitFor(
      () => win.webContents.executeJavaScript("window.__micTest.calls.length >= 2"),
      "no replacement microphone was requested after the track ended"
    );
    await sleep(700);
    const recoveredUi = await win.webContents.executeJavaScript(`({
      status: document.getElementById("card").dataset.status,
      detail: document.getElementById("detail-text").textContent,
    })`);
    const routeCapture = waitForMessage("audio:captured");
    win.webContents.send("record:stop");
    const routed = await routeCapture;
    const routedStats = wavStats(routed.wav);
    check(
      "a track that ends mid-take is replaced once and the take keeps recording",
      recoveredUi.status === "recording" &&
        (await win.webContents.executeJavaScript("window.__micTest.calls.length")) === 2,
      JSON.stringify(recoveredUi)
    );
    check(
      "the route change shows its notice on the card",
      /Microphone changed|switching/.test(recoveredUi.detail),
      recoveredUi.detail
    );
    check(
      "speech from before and after the route change is in the delivered WAV",
      routed.sid === 96 && routedStats.seconds >= 1.1 && routedStats.rms > 0.001,
      JSON.stringify(routedStats)
    );
    await win.webContents.executeJavaScript("window.__micTest.calls = []");

    // ---- Session 1: status order, and capture aligned with the UI ----------
    // Record every data-status transition from inside the page, so the order
    // is exact rather than sampled by polling.
    await win.webContents.executeJavaScript(`
      window.__statusLog = [document.getElementById("card").dataset.status];
      new MutationObserver(() => {
        const s = document.getElementById("card").dataset.status;
        if (window.__statusLog.at(-1) !== s) window.__statusLog.push(s);
      }).observe(document.getElementById("card"), {
        attributes: true,
        attributeFilter: ["data-status"],
      });
      "";
    `);

    await win.webContents.executeJavaScript("window.__statusLog = []");
    start(win, 1);
    const liveAt = await waitForStatus(win, "recording");
    const log = await win.webContents.executeJavaScript("window.__statusLog");
    check(
      "status shows starting before recording",
      log.indexOf("starting") !== -1 && log.indexOf("recording") > log.indexOf("starting"),
      `transitions=${JSON.stringify(log)}`
    );

    await sleep(SIGNAL_HOLD_MS); // "talk" for a bit while live
    const captured1P = waitForMessage("audio:captured");
    win.webContents.send("record:stop");
    const stoppedAt = Date.now();
    const captured1 = await captured1P;
    const stats1 = wavStats(captured1.wav);
    check("stop delivers the capture for the right session", captured1.sid === 1);
    check(
      "wav covers everything since Listening… appeared",
      stats1.seconds >= (stoppedAt - liveAt) / 1000 - WAV_LAG_ALLOWANCE_SEC,
      `wav=${stats1.seconds.toFixed(2)}s, ui-live window=${((stoppedAt - liveAt) / 1000).toFixed(2)}s, allowance=${WAV_LAG_ALLOWANCE_SEC}s`
    );
    check("captured audio is not silence", stats1.rms > 0.001, `rms=${stats1.rms.toFixed(4)}`);

    // ---- An unusable max-length cap must not end the take ------------------
    // A -5 s cap once armed setTimeout(stopRecording, -5000), which fires at
    // once: every dictation stopped the instant "Listening…" appeared (#210).
    // The overlay now falls back to the 300 s default instead.
    // The early stop shows as a capture delivered before anyone pressed stop
    // (the card itself keeps saying "Listening…"), so watch for that.
    const capCaptureP = waitForMessage("audio:captured");
    let capturedBeforeStop = false;
    capCaptureP.then(
      () => (capturedBeforeStop = true),
      () => {}
    );
    win.webContents.send("record:start", {
      sid: 210,
      deviceId: null,
      maxSeconds: -5,
      livePreview: { enabled: false },
    });
    await waitForStatus(win, "recording");
    await sleep(1000);
    check("a negative max-length cap does not stop the take", !capturedBeforeStop);
    win.webContents.send("record:stop");
    const capCapture = await capCaptureP;
    check("the take with a bad cap still delivers on stop", capCapture.sid === 210);

    // ---- The last minute before the cap counts down -----------------------
    // A 10 s cap is inside the 60 s warning window from the first samples, so
    // the card says it is stopping soon and the timer counts down in the
    // accent; stopping puts the take's length back on the timer.
    const warnCaptureP = waitForMessage("audio:captured");
    win.webContents.send("record:start", {
      sid: 270,
      deviceId: null,
      maxSeconds: 10,
      livePreview: { enabled: false },
    });
    await waitForStatus(win, "recording");
    await sleep(600);
    const warned = await win.webContents.executeJavaScript(`({
      title: document.getElementById("status-text").textContent,
      timer: document.getElementById("timer").textContent,
      flagged: document.getElementById("card").hasAttribute("data-cap-warning"),
      color: getComputedStyle(document.getElementById("timer")).color,
      accent: (() => {
        const probe = document.createElement("span");
        probe.style.color = "var(--accent)";
        document.getElementById("card").appendChild(probe);
        const value = getComputedStyle(probe).color;
        probe.remove();
        return value;
      })(),
    })`);
    check("the last minute says the take is stopping soon", warned.title === "Stopping soon…", warned.title);
    check("the last minute counts down to the cap", /^−0:(10|09|08)$/.test(warned.timer), warned.timer);
    check(
      "the countdown wears the accent",
      warned.flagged && warned.color === warned.accent,
      `flag=${warned.flagged} color=${warned.color} accent=${warned.accent}`
    );
    // The recording state in both palettes (#348): the countdown and the
    // filled capture dot wear each palette's own accent, and the switch
    // happens mid-take without a reload.
    const recordingColors = () =>
      win.webContents.executeJavaScript(`({
      timer: getComputedStyle(document.getElementById("timer")).color,
      dot: getComputedStyle(document.getElementById("status-dot")).backgroundColor,
      glow: getComputedStyle(document.getElementById("status-dot")).boxShadow,
    })`);
    const darkRec = await recordingColors();
    nativeTheme.themeSource = "light";
    let lightRec;
    for (let i = 0; i < 100; i++) {
      lightRec = await recordingColors();
      if (lightRec.timer === ACCENT.light) break;
      await sleep(20);
    }
    nativeTheme.themeSource = "dark";
    const glowRgb = (shadow) => (shadow.match(/rgba?\((\d+), (\d+), (\d+)/) || []).slice(1, 4).join(",");
    check(
      "the recording countdown and dot wear each palette's accent",
      darkRec.timer === ACCENT.dark &&
        darkRec.dot === ACCENT.dark &&
        lightRec.timer === ACCENT.light &&
        lightRec.dot === ACCENT.light &&
        glowRgb(lightRec.glow) === ACCENT.light.match(/\d+/g).join(","),
      JSON.stringify({ darkRec, lightRec, ACCENT })
    );
    win.webContents.send("record:stop");
    const warnCapture = await warnCaptureP;
    check("a warned take still delivers on stop", warnCapture.sid === 270);
    const after = await win.webContents.executeJavaScript(`({
      timer: document.getElementById("timer").textContent,
      flagged: document.getElementById("card").hasAttribute("data-cap-warning"),
    })`);
    check(
      "stopping restores the take's length on the timer",
      /^0:0\d$/.test(after.timer) && !after.flagged,
      `timer=${after.timer} flag=${after.flagged}`
    );

    // ---- Session 2: stop racing mic startup resolves as abandoned ----------
    const cancelled2P = waitForMessage("record:cancelled");
    start(win, 2);
    win.webContents.send("record:stop"); // lands while getUserMedia is pending
    const cancelled2 = await cancelled2P;
    check("stop before mic-live resolves as an abandoned attempt", cancelled2.sid === 2, `sid=${cancelled2.sid}`);

    // ---- Session 3: the shared context records again after reuse -----------
    const t0 = Date.now();
    start(win, 3);
    await waitForStatus(win, "recording");
    console.log(`[overlay-smoke] warm start -> mic live in ${Date.now() - t0}ms`);
    await sleep(SIGNAL_HOLD_MS);
    const captured3P = waitForMessage("audio:captured");
    win.webContents.send("record:stop");
    const stats3 = wavStats((await captured3P).wav);
    check(
      "later session records on the reused audio engine",
      stats3.seconds > 0.4 && stats3.rms > 0.001,
      `wav=${stats3.seconds.toFixed(2)}s rms=${stats3.rms.toFixed(4)}`
    );

    // ---- Record cues (#341): off by default, tied to real capture --------
    const cueLog = () =>
      // biome-ignore lint/suspicious/noTemplateCurlyInString: page code, evaluated in the overlay
      win.webContents.executeJavaScript("cueLog.map((c) => `${c.cue}:${c.sid}:${c.played}`)");
    check(
      "no record cue plays when sounds are off (the default)",
      (await cueLog()).length === 0,
      JSON.stringify(await cueLog())
    );
    const startWithSounds = (sid, volume = 0.5) =>
      win.webContents.send("record:start", {
        sid,
        deviceId: null,
        maxSeconds: 30,
        livePreview: { enabled: false },
        sounds: { volume },
      });

    // A normal take: one start cue on the first samples, "Listening…" only
    // after its guard, one stop cue, and the take still covers the window
    // the card invited speech in.
    await win.webContents.executeJavaScript("window.__statusLog = []");
    startWithSounds(341);
    const cueLiveAt = await waitForStatus(win, "recording");
    const cueGuard = await win.webContents.executeJavaScript(`({
      until: recording.guardUntil,
      spent: recording.guardSpent,
      cueEndFrame: Math.ceil(cuePlayer.active.endTime * audioContext.sampleRate),
      statuses: window.__statusLog,
    })`);
    check(
      "record cues: the start cue plays on the first samples",
      JSON.stringify(await cueLog()) === JSON.stringify(["start:341:true"]),
      JSON.stringify(await cueLog())
    );
    check(
      "record cues: the take begins after the start cue's last frame",
      cueGuard.spent && cueGuard.until > cueGuard.cueEndFrame,
      `guardUntil=${cueGuard.until} cueEnd=${cueGuard.cueEndFrame}`
    );
    check(
      "record cues: still starting before recording",
      cueGuard.statuses.indexOf("starting") !== -1 &&
        cueGuard.statuses.indexOf("recording") > cueGuard.statuses.indexOf("starting"),
      JSON.stringify(cueGuard.statuses)
    );
    await sleep(800);
    const cueCaptureP = waitForMessage("audio:captured");
    win.webContents.send("record:stop");
    const cueStoppedAt = Date.now();
    const cueStats = wavStats((await cueCaptureP).wav);
    check(
      "record cues: the take with sounds on covers everything since Listening…",
      cueStats.seconds >= (cueStoppedAt - cueLiveAt) / 1000 - WAV_LAG_ALLOWANCE_SEC && cueStats.rms > 0.001,
      `wav=${cueStats.seconds.toFixed(2)}s window=${((cueStoppedAt - cueLiveAt) / 1000).toFixed(2)}s rms=${cueStats.rms.toFixed(4)}`
    );
    check(
      "record cues: one start and one stop for a normal take",
      JSON.stringify(await cueLog()) === JSON.stringify(["start:341:true", "stop:341:true"]),
      JSON.stringify(await cueLog())
    );

    // Stopped inside the start cue's window: nothing was kept, so the take is
    // abandoned, but the start the user heard is paired with a stop. The stop
    // is sent from inside the page the moment the guard is armed.
    await win.webContents.executeJavaScript(`
      cueLog.length = 0;
      window.__stopInGuard = setInterval(() => {
        if (recording?.guardUntil > 0 && !recording.guardSpent) {
          clearInterval(window.__stopInGuard);
          window.__stoppedInGuard = true;
          stopRecording();
        }
      }, 0);
      window.__stoppedInGuard = false;
      "";
    `);
    const guardCancelP = waitForMessage("record:cancelled");
    startWithSounds(342);
    const guardCancel = await guardCancelP;
    const stoppedInGuard = await win.webContents.executeJavaScript(
      "clearInterval(window.__stopInGuard), window.__stoppedInGuard"
    );
    check(
      "record cues: a stop during the start cue is an abandoned attempt with a stop cue",
      stoppedInGuard &&
        guardCancel.sid === 342 &&
        JSON.stringify(await cueLog()) === JSON.stringify(["start:342:true", "stop:342:true"]),
      `inGuard=${stoppedInGuard} sid=${guardCancel.sid} cues=${JSON.stringify(await cueLog())}`
    );

    // Stop racing mic startup: no samples, so no cue at all.
    await win.webContents.executeJavaScript("cueLog.length = 0");
    const raceCancelP = waitForMessage("record:cancelled");
    startWithSounds(343);
    win.webContents.send("record:stop");
    await raceCancelP;
    await sleep(200);
    check(
      "record cues: a stop before the mic is live plays nothing",
      (await cueLog()).length === 0,
      JSON.stringify(await cueLog())
    );

    // A failed start never sounds like success: only the error cue.
    await win.webContents.executeJavaScript("cueLog.length = 0; window.__micTest.failDefault = true");
    const cueErrorP = waitForMessage("record:error");
    startWithSounds(344);
    await cueErrorP;
    await win.webContents.executeJavaScript("window.__micTest.failDefault = false");
    micErrors.length = 0;
    check(
      "record cues: a failed mic start plays only the error cue",
      JSON.stringify(await cueLog()) === JSON.stringify(["error:344:true"]),
      JSON.stringify(await cueLog())
    );

    // A broken audio output must never cost the take: oscillators that throw
    // play nothing, guard nothing, and the dictation still delivers.
    await win.webContents.executeJavaScript(`
      cueLog.length = 0;
      window.__realOscillator = AudioContext.prototype.createOscillator;
      AudioContext.prototype.createOscillator = () => { throw new Error("no output"); };
      "";
    `);
    startWithSounds(345);
    await waitForStatus(win, "recording");
    await sleep(SIGNAL_HOLD_MS);
    const brokenGuard = await win.webContents.executeJavaScript("recording.guardUntil");
    const brokenCaptureP = waitForMessage("audio:captured");
    win.webContents.send("record:stop");
    const brokenStats = wavStats((await brokenCaptureP).wav);
    await win.webContents.executeJavaScript("AudioContext.prototype.createOscillator = window.__realOscillator; ''");
    check(
      "record cues: a cue that cannot play guards nothing and the take still delivers",
      brokenGuard === 0 &&
        brokenStats.seconds > 0.3 &&
        brokenStats.rms > 0.001 &&
        JSON.stringify(await cueLog()) === JSON.stringify(["start:345:false", "stop:345:false"]),
      `guard=${brokenGuard} wav=${brokenStats.seconds.toFixed(2)}s rms=${brokenStats.rms.toFixed(4)} cues=${JSON.stringify(await cueLog())}`
    );
    await win.webContents.executeJavaScript("cueLog.length = 0");

    // ---- Session 4/5: cancel mid-startup, then a full session again --------
    start(win, 4);
    win.webContents.send("record:cancel"); // lands while getUserMedia is pending
    await sleep(300);
    start(win, 5);
    await waitForStatus(win, "recording");
    await sleep(SIGNAL_HOLD_MS);
    const captured5P = waitForMessage("audio:captured");
    win.webContents.send("record:stop");
    const captured5 = await captured5P;
    const stats5 = wavStats(captured5.wav);
    check(
      "recording works after a cancel mid-startup",
      captured5.sid === 5 && stats5.seconds > 0.4 && stats5.rms > 0.001,
      `wav=${stats5.seconds.toFixed(2)}s rms=${stats5.rms.toFixed(4)}`
    );

    // ---- Session 5b: the discard hotkey runs the ✕ key's own handler --------
    // record:discard (pushed by the discard hotkey / `earheart --discard`)
    // must do what clicking ✕ does in each phase: discard the take while
    // recording, cancel while processing (and only dismiss during delivery —
    // checked with the delivery state below).
    win.webContents.send("record:start", {
      sid: 51,
      deviceId: null,
      maxSeconds: 30,
      livePreview: { enabled: false },
      discardHotkey: "Ctrl+Alt+D",
    });
    await waitForStatus(win, "recording");
    const discardTitle = await win.webContents.executeJavaScript(`document.getElementById("cancel").title`);
    check(
      "the ✕ key's tooltip names the discard hotkey",
      discardTitle === "Discard — nothing is typed (Ctrl+Alt+D)",
      `title=${JSON.stringify(discardTitle)}`
    );
    const discarded51P = waitForMessage("record:cancelled");
    win.webContents.send("record:discard");
    const discarded51 = await discarded51P;
    check("the discard hotkey discards a live take", discarded51.sid === 51, `sid=${discarded51.sid}`);
    win.webContents.send("pipeline:status", { status: "transcribing" });
    await waitForStatus(win, "transcribing");
    const processingCancelP = waitForMessage("pipeline:cancel");
    win.webContents.send("record:discard");
    const processingCancel = await processingCancelP;
    check(
      "the discard hotkey cancels while processing",
      !processingCancel?.dismiss,
      JSON.stringify(processingCancel ?? null)
    );

    // ---- Session 6: pause holds capture; the paused span is excluded --------
    // Speak ~0.5s, pause ~0.6s (the fake mic keeps producing tone — none of it
    // may land in the capture), resume and speak ~0.5s more. The WAV must
    // cover only the live spans, and the timer must agree with it.
    //
    // The live spans are MEASURED, not assumed: the read-backs below (lit
    // pixels, waveform columns, UI state) all happen while the take is live,
    // and on a descheduled CI runner each IPC round-trip adds real recorded
    // time. Comparing against a hardcoded "~1.0s" made this check fail on
    // macOS for latency rather than for the leak it exists to catch. Stamp each
    // status transition instead — waitForStatus already returns the time it saw
    // one — so the expectation stretches with the runner.
    start(win, 6);
    const liveAt6 = await waitForStatus(win, "recording");
    const wave0 = await waveFrames();
    await sleep(500);
    // The waveform is the bar's proof of hearing: while live, the canvas must
    // actually carry paint (a drawMeter throw would kill the rAF loop
    // silently and leave a dead bar with every IPC check still green).
    const litPixels = await win.webContents.executeJavaScript(`(() => {
      const c = document.getElementById("meter");
      const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
      let n = 0;
      for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++;
      return n;
    })()`);
    check("waveform paints while recording", litPixels > 0, `lit=${litPixels}`);
    // Ripple · Pulses, driven deterministically (synchronously, so the rAF
    // loop can't interleave; the detector and row state are put back after).
    const pulses = await win.webContents.executeJavaScript(`(() => {
      const saved = {
        waveGlow,
        waveFloor,
        waveHeardMs,
        waveCeilDb,
        waveBurstSinceMs,
        waveBurstArmed,
        waveBurstSlow,
        waveCrests,
        waveBars,
      };
      const c = document.getElementById("meter");
      const ctx = c.getContext("2d");
      const { dpr, bar, pitch } = waveGeometry();
      const count = waveBarCount();
      const mid = (count - 1) / 2;
      // Adaptive noise floor: steady room tone settles to 0, speech above it
      // lifts clearly, and returning to room tone settles back to 0.
      waveFloor = 0;
      waveHeardMs = 0;
      waveCeilDb = WAVE_FULL_DB;
      let roomVoice = 0;
      for (let k = 0; k < 60; k++) roomVoice = waveVoice(0.02, 16);
      let speechVoice = 0;
      for (let k = 0; k < 12; k++) speechVoice = Math.max(speechVoice, waveVoice(0.08, 16));
      let afterVoice = 0;
      for (let k = 0; k < 10; k++) afterVoice = waveVoice(0.02, 16);
      // Burst emission: three spaced words emit 3 crests, silence emits 0, and
      // 1s of sustained speech emits at the ~240ms burst cadence (not every frame).
      const bursts = (frames) => {
        waveBurstSinceMs = WAVE_BURST_MS;
        waveBurstArmed = true;
        waveBurstSlow = 0;
        let n = 0;
        frames.forEach((voice) => { if (waveBurst(voice, 16) > 0) n++; });
        return n;
      };
      const word = [...Array(10).fill(0.75), ...Array(10).fill(0)];
      const words = bursts([...word, ...word, ...word]);
      const sustained = bursts(Array(60).fill(0.6));
      const silence = bursts(Array(60).fill(0.02));
      // One crest at increasing ages: where is it, and are the bars fixed?
      waveGlow = 0;
      const ages = [];
      const runs = [];
      for (let age = 0; age <= 480; age += 80) {
        waveCrests = [{ age, amp: 0.9 }];
        waveBars = waveTargets(count, pitch / dpr);
        const right = waveBars.slice(mid);
        const left = waveBars.slice(0, mid + 1).reverse();
        ages.push({
          age,
          at: right.indexOf(Math.max(...right)),
          mirrored: right.every((v, k) => Math.abs(v - left[k]) < 1e-9),
        });
        drawMeter();
        const row = ctx.getImageData(0, (c.height >> 1) - 1, c.width, 1).data;
        const centres = [];
        let start = -1;
        for (let x = 0; x <= c.width; x++) {
          const lit = x < c.width && row[x * 4 + 3] > 0;
          if (lit && start < 0) start = x;
          if (!lit && start >= 0) { centres.push((start + x) / 2); start = -1; }
        }
        runs.push(centres);
      }
      ({
        waveGlow,
        waveFloor,
        waveHeardMs,
        waveCeilDb,
        waveBurstSinceMs,
        waveBurstArmed,
        waveBurstSlow,
        waveCrests,
        waveBars,
      } = saved);
      drawMeter();
      return { roomVoice, speechVoice, afterVoice, words, sustained, silence, ages, runs, count, bar, pitch };
    })()`);
    check(
      "the adaptive noise floor ignores steady room tone and lifts on speech",
      pulses.roomVoice === 0 && pulses.speechVoice > 0.5 && pulses.afterVoice === 0,
      `room=${pulses.roomVoice} speech=${pulses.speechVoice} after=${pulses.afterVoice}`
    );
    check(
      "the waveform emits crests on word bursts and sustained cadence, none on silence",
      pulses.words === 3 && pulses.sustained >= 3 && pulses.sustained <= 5 && pulses.silence === 0,
      `words=${pulses.words} sustained=${pulses.sustained} silence=${pulses.silence}`
    );
    const travel = pulses.ages.map((a) => a.at);
    check(
      "a crest travels outward from the centre, the same on both sides",
      travel.every((at, k) => k === 0 || at > travel[k - 1]) && pulses.ages.every((a) => a.mirrored),
      JSON.stringify(pulses.ages)
    );
    // The bars never move: every frame finds the same bar centres, one pitch
    // apart, whatever the crest is doing.
    const firstRun = JSON.stringify(pulses.runs[0]);
    check(
      "the waveform's bars stay in place, one pitch apart, in every frame",
      pulses.runs[0].length === pulses.count &&
        pulses.runs.every((r) => JSON.stringify(r) === firstRun) &&
        pulses.runs[0].slice(1).every((x, k) => x - pulses.runs[0][k] === pulses.pitch),
      `bars=${pulses.runs.map((r) => r.length).join(",")} expected ${pulses.count}, pitch=${pulses.pitch}`
    );
    // The wave is painted in the palette's --accent (read from tokens.css, no
    // copy in overlay.js). Rounded caps leave their edge pixels partly
    // transparent (the left-edge fade is a CSS mask, not in the canvas):
    // take the most opaque pixel, whose un-premultiplied colour is the fill
    // to within rounding.
    const wavePaint = () =>
      win.webContents.executeJavaScript(`(() => {
      const c = document.getElementById("meter");
      const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
      let best = -1;
      for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 0 && (best < 0 || d[i + 3] > d[best + 3])) best = i;
      return best < 0 ? null : [d[best], d[best + 1], d[best + 2], d[best + 3]];
    })()`);
    const isAccent = (px, scheme) =>
      !!px && px[3] >= 128 && ACCENT[scheme].match(/\d+/g).every((v, k) => Math.abs(Number(v) - px[k]) <= 4);
    const darkWave = await wavePaint();
    // Drive pause through the real channel (pause hotkey / `earheart --pause`
    // land here), so the preload whitelist and the renderer handler are both
    // exercised.
    win.webContents.send("record:pause-toggle");
    const pausedAt6 = await waitForStatus(win, "paused");
    const wave1 = await waveFrames();
    // Paused, the take's frozen wave must recolour on a scheme flip too (the
    // overlay repaints on prefers-color-scheme change, not only per frame).
    // Paused time is not recorded, so this costs the measured spans nothing.
    nativeTheme.themeSource = "light";
    let lightWave;
    for (let i = 0; i < 100; i++) {
      lightWave = await wavePaint();
      if (isAccent(lightWave, "light")) break;
      await sleep(20);
    }
    nativeTheme.themeSource = "dark";
    let backWave;
    for (let i = 0; i < 100; i++) {
      backWave = await wavePaint();
      if (isAccent(backWave, "dark")) break;
      await sleep(20);
    }
    check(
      "the waveform is drawn in each palette's accent, and recolours when the scheme flips",
      isAccent(darkWave, "dark") && isAccent(lightWave, "light") && isAccent(backWave, "dark"),
      JSON.stringify({ darkWave, lightWave, backWave, ACCENT })
    );
    // Lower bound only: it is what detects a frozen rAF loop. An upper bound
    // would trip on descheduled CI runners (see WAV_LAG_ALLOWANCE_SEC above)
    // without catching anything the lower bound doesn't.
    check(
      "waveform frame clock runs while live",
      wave1 - wave0 >= 10,
      `frames=${wave1 - wave0} over ~500ms (0 means the frame clock is not running)`
    );
    // The paused key must SAY it resumes: play glyph shown, pause glyph
    // hidden, aria-pressed latched — and the hint's detail line takes the
    // wave area (data-detail), while stop/pause both stay usable.
    const pausedUi = await uiState();
    check(
      "paused key shows the resume glyph and latches aria-pressed",
      pausedUi.resumeDisplay === "block" && pausedUi.pauseDisplay === "none" && pausedUi.ariaPressed === "true",
      `resume=${pausedUi.resumeDisplay} pause=${pausedUi.pauseDisplay} aria-pressed=${pausedUi.ariaPressed}`
    );
    check("paused hint fits two lines with font headroom", fitsTwoLines(pausedUi), fitDetail(pausedUi));
    check(
      "paused hint takes the detail line (data-detail set)",
      // Visible, whatever box it uses (the line clamp computes to flow-root).
      pausedUi.dataDetail === true && Boolean(pausedUi.detailDisplay) && pausedUi.detailDisplay !== "none",
      `data-detail=${pausedUi.dataDetail} detail display=${pausedUi.detailDisplay}`
    );
    check(
      "stop and pause stay usable while paused",
      pausedUi.stopDisabled === false && pausedUi.pauseDisabled === false
    );
    // Mid-take, cancelling really does mean nothing is typed — the X key must
    // say so (it relabels to "Dismiss" only once that stops being true).
    check(
      "discard key promises Discard while a take is live",
      pausedUi.cancelTitle === "Discard — nothing is typed" && pausedUi.cancelAria === "Discard dictation",
      `title=${JSON.stringify(pausedUi.cancelTitle)} aria=${JSON.stringify(pausedUi.cancelAria)}`
    );
    await sleep(600);
    // Paused, the row comes to rest: the crests in flight finish, the glow
    // falls, and the loop idles until resume.
    const restState = () =>
      win.webContents.executeJavaScript("({ idle: meterRaf === null, crests: waveCrests.length, glow: waveGlow })");
    let pausedRest = await restState();
    for (let i = 0; i < 50 && !pausedRest.idle; i++) {
      await sleep(20);
      pausedRest = await restState();
    }
    const wave2 = await waveFrames();
    await sleep(150);
    const wave2b = await waveFrames();
    check(
      "waveform comes to rest while paused",
      pausedRest.idle && pausedRest.crests === 0 && wave2b === wave2,
      `${JSON.stringify(pausedRest)} frames grew ${wave2b - wave2} while resting`
    );
    win.webContents.send("record:pause-toggle");
    const resumedAt6 = await waitForStatus(win, "recording");
    // Resume must clear the latch and the detail line in lockstep — a
    // data-detail left set would dim the waveform to 7% for the rest of the
    // app's lifetime.
    const resumedUi = await uiState();
    check(
      "resume restores the pause glyph and clears the detail line",
      resumedUi.pauseDisplay === "block" &&
        resumedUi.resumeDisplay === "none" &&
        resumedUi.ariaPressed === "false" &&
        resumedUi.dataDetail === false &&
        resumedUi.detailDisplay === "none",
      `pause=${resumedUi.pauseDisplay} resume=${resumedUi.resumeDisplay} aria-pressed=${resumedUi.ariaPressed} data-detail=${resumedUi.dataDetail}`
    );
    await sleep(500);
    const wave3 = await waveFrames();
    check(
      "waveform frame clock resumes with the take",
      wave3 - wave2b >= 10,
      `frames=${wave3 - wave2b} over ~500ms resumed`
    );
    const captured6P = waitForMessage("audio:captured");
    win.webContents.send("record:stop");
    const stoppedAt6 = Date.now();
    const captured6 = await captured6P;
    const stats6 = wavStats(captured6.wav);
    // Both bounds carry weight here. The lower one says nothing live was
    // dropped; the upper one is the actual subject of the check — the paused
    // span must not be in the WAV. The allowance is well under the ~0.6s pause,
    // so a leak still fails even though runner latency no longer does.
    const live6 = (pausedAt6 - liveAt6 + (stoppedAt6 - resumedAt6)) / 1000;
    const paused6 = (resumedAt6 - pausedAt6) / 1000;
    check(
      "paused span is excluded from the capture",
      captured6.sid === 6 &&
        stats6.seconds >= live6 - WAV_LAG_ALLOWANCE_SEC &&
        stats6.seconds <= live6 + WAV_LAG_ALLOWANCE_SEC,
      `wav=${stats6.seconds.toFixed(2)}s, ui-live window=${live6.toFixed(2)}s, ` +
        `paused=${paused6.toFixed(2)}s, allowance=${WAV_LAG_ALLOWANCE_SEC}s`
    );
    const timer6 = await win.webContents.executeJavaScript(`document.getElementById("timer").textContent`);
    check("timer counts captured audio only", timer6 === "0:00" || timer6 === "0:01", `timer=${timer6}`);

    // ---- Dismissing during delivery only hides the overlay -----------------
    win.webContents.send("pipeline:status", { status: "delivering" });
    await waitForStatus(win, "delivering");
    const deliveringUi = await uiState();
    check(
      "discard key is labelled Dismiss while text is being typed",
      deliveringUi.cancelTitle === "Dismiss" && deliveringUi.cancelAria === "Dismiss",
      `title=${JSON.stringify(deliveringUi.cancelTitle)} aria=${JSON.stringify(deliveringUi.cancelAria)}`
    );
    const dismissRequestP = waitForMessage("pipeline:cancel");
    await win.webContents.executeJavaScript(`document.getElementById("cancel").click()`);
    const dismissRequest = await dismissRequestP;
    check(
      "delivery-time X sends a dismiss-only request",
      dismissRequest?.dismiss === true,
      JSON.stringify(dismissRequest)
    );
    const hotkeyDismissP = waitForMessage("pipeline:cancel");
    win.webContents.send("record:discard");
    const hotkeyDismiss = await hotkeyDismissP;
    check(
      "the discard hotkey during delivery sends the same dismiss-only request",
      hotkeyDismiss?.dismiss === true,
      JSON.stringify(hotkeyDismiss)
    );

    // ---- A stage being retried says so on its detail line ------------------
    // The title stays the phase's; the detail line counts the tries, and the
    // next plain status for the phase clears it again.
    const readStatusLine = () =>
      win.webContents.executeJavaScript(
        `[document.getElementById("status-text").textContent, document.getElementById("detail-text").textContent]`
      );
    const waitForDetail = async (want) => {
      const deadline = Date.now() + 15000;
      for (;;) {
        const line = await readStatusLine();
        if (line[1] === want || Date.now() > deadline) return line;
        await sleep(10);
      }
    };
    win.webContents.send("pipeline:status", { status: "cleaning", detail: { retry: { attempt: 2, of: 3 } } });
    await waitForStatus(win, "cleaning");
    const retryLine = await waitForDetail("Retrying (try 2 of 3)…");
    check(
      "a retried stage keeps its title and counts the tries",
      retryLine[0] === "Cleaning up…" && retryLine[1] === "Retrying (try 2 of 3)…",
      JSON.stringify(retryLine)
    );
    win.webContents.send("pipeline:status", { status: "cleaning" });
    const plainLine = await waitForDetail("");
    check("a plain status clears the retry line", plainLine[1] === "", JSON.stringify(plainLine));

    // ---- Terminal state: the keys go inert once the dictation lands --------
    // Done is the bar's only filled key; a regression in setStatus's
    // enablement branch would leave it lit and clickable after delivery.
    win.webContents.send("pipeline:status", {
      status: "done",
      detail: { preview: "staged preview" },
    });
    await waitForStatus(win, "done");
    const doneUi = await uiState();
    check(
      "Done and pause go inert once the dictation is delivered",
      doneUi.stopDisabled === true && doneUi.pauseDisabled === true,
      `stop.disabled=${doneUi.stopDisabled} pause.disabled=${doneUi.pauseDisabled}`
    );
    // Settled: the X key stops promising a discard it can no longer perform.
    check(
      "discard key relabels to Dismiss once the take is settled",
      doneUi.cancelTitle === "Dismiss" && doneUi.cancelAria === "Dismiss",
      `title=${JSON.stringify(doneUi.cancelTitle)} aria=${JSON.stringify(doneUi.cancelAria)}`
    );
    win.webContents.send("pipeline:status", {
      status: "done",
      detail: {
        preview: "raw text",
        method: "clipboard",
        note: "Paste with Ctrl+V",
        incomplete: true,
        rawReason: "cleanup-downloading",
      },
    });
    await waitForStatus(win, "done");
    const rawNotice = await win.webContents.executeJavaScript(
      '({ reason: document.getElementById("raw-reason").textContent, visible: !document.getElementById("raw-reason").hidden, detail: document.getElementById("detail-text").textContent, title: document.getElementById("status-text").textContent })'
    );
    check(
      "raw cleanup-download reason coexists with paste guidance and incomplete status",
      rawNotice.visible &&
        /still downloading/.test(rawNotice.reason) &&
        rawNotice.detail === "Paste with Ctrl+V" &&
        /incomplete/.test(rawNotice.title),
      JSON.stringify(rawNotice)
    );
    if (process.env.EARHEART_WIZARD_SCREENSHOTS) {
      await win.webContents.executeJavaScript(
        "new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))"
      );
      require("node:fs").writeFileSync(
        require("node:path").join(process.env.EARHEART_WIZARD_SCREENSHOTS, "overlay-raw-cleanup.png"),
        (await win.webContents.capturePage()).toPNG()
      );
    }
    // A paste held back because another app took the clipboard over (#291):
    // nothing was pasted OR copied, so the card must say neither.
    win.webContents.send("pipeline:status", {
      status: "done",
      detail: { preview: "the agent prompt", method: "clipboard-changed", note: "Copy it from the tray menu" },
    });
    await waitForStatus(win, "done");
    await waitFor(
      () =>
        win.webContents.executeJavaScript(
          'document.getElementById("status-text").textContent.startsWith("Not pasted")'
        ),
      "the held-back paste never showed its title"
    );
    const heldBack = await win.webContents.executeJavaScript(
      '({ title: document.getElementById("status-text").textContent, detail: document.getElementById("detail-text").textContent })'
    );
    check(
      "a paste held back by a clipboard change says it wasn't pasted or copied",
      heldBack.title === "Not pasted — the clipboard changed" && heldBack.detail === "Copy it from the tray menu",
      JSON.stringify(heldBack)
    );
    // An interrupted dictation says so where the delivery title goes: the
    // notification is gone seconds later, this is what stays on screen.
    win.webContents.send("pipeline:status", {
      status: "done",
      detail: { preview: "staged preview", method: "paste", incomplete: true },
    });
    await waitForStatus(win, "done");
    const incompleteTitle = await win.webContents.executeJavaScript(
      `document.getElementById("status-text").textContent`
    );
    check(
      "an interrupted dictation is named in the done state",
      /incomplete/i.test(incompleteTitle),
      `title=${JSON.stringify(incompleteTitle)}`
    );
    win.webContents.send("pipeline:status", {
      status: "done",
      detail: { preview: "staged preview", method: "paste" },
    });
    await waitForStatus(win, "done");
    const wholeTitle = await win.webContents.executeJavaScript(`document.getElementById("status-text").textContent`);
    check(
      "a complete dictation keeps the plain delivery title",
      wholeTitle === "Pasted",
      `title=${JSON.stringify(wholeTitle)}`
    );

    // The tooltip mirror is conditional on clipping; the staged preview is
    // short, so no tooltip should be set.
    check(
      "short detail lines carry no tooltip",
      doneUi.detailTitle === "",
      `title=${JSON.stringify(doneUi.detailTitle)}`
    );
    // Long errors stay compact while the tooltip preserves the full message.
    const longMsg =
      "Microphone did not deliver audio in time — check the input device in " +
      "Settings, then unplug and replug it, restart the audio service, and " +
      "try again closer to the microphone";
    win.webContents.send("pipeline:status", {
      status: "error",
      detail: { message: longMsg },
    });
    await waitForStatus(win, "error");
    const errUi = await uiState();
    check(
      "long error details carry the full text as a tooltip",
      errUi.detailTitle === longMsg,
      `title length=${errUi.detailTitle.length}, expected ${longMsg.length}`
    );

    // ---- A failed transcription's recording, offered back (#293) ----------
    // The row says the take is kept, fits in the card, and its pills reach
    // the pipeline; an error with nothing held, or the next status, hides it.
    const takeSends = [];
    const onTakeRetry = () => takeSends.push("retry");
    const onTakeDiscard = () => takeSends.push("discard");
    ipcMain.on("pipeline:retry", onTakeRetry);
    ipcMain.on("pipeline:discard-take", onTakeDiscard);
    const takeUi = () =>
      win.webContents.executeJavaScript(`(() => {
        const row = document.getElementById("take-actions");
        const r = row.getBoundingClientRect();
        return { visible: !row.hidden, note: document.getElementById("take-note").textContent,
                 bottom: r.bottom, inner: window.innerHeight };
      })()`);
    win.webContents.send("pipeline:status", {
      status: "error",
      detail: { message: "STT request timed out", failedTake: { expiresInSec: 600 } },
    });
    await waitForStatus(win, "error");
    await waitFor(() => takeUi().then((t) => t.visible && t.bottom <= t.inner), "the take row never fit in the card");
    const shownTake = await takeUi();
    check(
      "a failed take's row says the recording is kept, inside the card",
      shownTake.note === "Recording kept for 10 min" && shownTake.bottom <= shownTake.inner,
      JSON.stringify(shownTake)
    );
    await win.webContents.executeJavaScript('document.getElementById("take-retry").click(); true');
    await waitFor(() => takeSends.length === 1, "Retry never reached main");
    check("Retry sends pipeline:retry and hides the row", takeSends[0] === "retry" && !(await takeUi()).visible);
    win.webContents.send("pipeline:status", {
      status: "error",
      detail: { message: "STT request timed out", failedTake: { expiresInSec: 300 } },
    });
    await waitFor(() => takeUi().then((t) => t.visible), "the take row didn't come back");
    await win.webContents.executeJavaScript('document.getElementById("take-discard").click(); true');
    await waitFor(() => takeSends.length === 2, "Discard never reached main");
    check("Discard sends pipeline:discard-take", takeSends[1] === "discard");
    // Released elsewhere (tray, expiry): a card still showing the row drops it.
    win.webContents.send("pipeline:status", {
      status: "error",
      detail: { message: "STT request timed out", failedTake: { expiresInSec: 600 } },
    });
    await waitFor(() => takeUi().then((t) => t.visible), "the take row didn't come back");
    win.webContents.send("pipeline:take-released");
    await waitFor(() => takeUi().then((t) => !t.visible), "a released take was still offered");
    check("a take released elsewhere stops being offered", true);
    // An error with nothing held, after the row was showing, offers no retry.
    win.webContents.send("pipeline:status", {
      status: "error",
      detail: { message: "STT request timed out", failedTake: { expiresInSec: 600 } },
    });
    await waitFor(() => takeUi().then((t) => t.visible), "the take row didn't come back");
    win.webContents.send("pipeline:status", { status: "error", detail: { message: "paste tool missing" } });
    await waitFor(
      () =>
        win.webContents.executeJavaScript(
          'document.getElementById("detail-text").textContent === "paste tool missing"'
        ),
      "the plain error never showed"
    );
    check("an error with nothing held offers no retry", !(await takeUi()).visible);
    ipcMain.removeListener("pipeline:retry", onTakeRetry);
    ipcMain.removeListener("pipeline:discard-take", onTakeDiscard);

    // ---- Detail line geometry inside the 32px wave strip -------------------
    // The detail line shares #wave with the absolutely positioned canvas and
    // progress track, so its placement comes from #wave's own layout. A
    // one-line detail must sit centred in the strip, and a detail that wraps
    // to two lines must fit inside it (#242: the line sat at the top, and a
    // wrapped one spilled 4px past the strip). Measured from real layout, not
    // from the CSS text, so any regression that moves the box is caught.
    await win.webContents.executeJavaScript("document.fonts.ready.then(() => true)");
    const waveGeometry = () =>
      win.webContents.executeJavaScript(`(() => {
        const box = (el) => {
          const r = el.getBoundingClientRect();
          return { top: r.top, bottom: r.bottom, left: r.left, right: r.right,
                   width: r.width, height: r.height };
        };
        const detail = document.getElementById("detail-text");
        const range = document.createRange();
        range.selectNodeContents(detail);
        const lines = [...range.getClientRects()].filter((r) => r.width > 0);
        const lineTops = [...new Set(lines.map((r) => Math.round(r.top)))];
        const progress = document.getElementById("progress");
        return {
          wave: box(document.getElementById("wave")),
          meter: box(document.getElementById("meter")),
          detail: box(detail),
          progress: progress.hidden ? null : box(progress),
          card: box(document.getElementById("card")),
          lineCount: lineTops.length,
          linesTop: Math.min(...lines.map((r) => r.top)),
          linesBottom: Math.max(...lines.map((r) => r.bottom)),
          scrollHeight: detail.scrollHeight,
          clientHeight: detail.clientHeight,
          title: detail.title,
          text: detail.textContent,
        };
      })()`);
    const centerOf = (r) => (r.top + r.bottom) / 2;
    const fmt = (g) =>
      `lines=${g.lineCount} wave=${g.wave.top.toFixed(1)}..${g.wave.bottom.toFixed(1)} ` +
      `detail=${g.detail.top.toFixed(1)}..${g.detail.bottom.toFixed(1)} ` +
      `Δcenter=${(centerOf(g.detail) - centerOf(g.wave)).toFixed(2)}px ` +
      `scroll=${g.scrollHeight}/${g.clientHeight}`;
    // The canvas fills the strip and the strip stays 32px, whatever the
    // detail line is doing (AC: the detail fix must not move its siblings).
    const meterFillsWave = (g) =>
      g.wave.height === 32 && ["top", "bottom", "left", "right"].every((k) => Math.abs(g.meter[k] - g.wave[k]) <= 0.5);
    const stageDone = async (preview) => {
      win.webContents.send("pipeline:status", {
        status: "done",
        detail: { preview, method: "paste" },
      });
      await waitForStatus(win, "done");
      const deadline = Date.now() + 2000;
      let g = await waveGeometry();
      while (g.text !== preview && Date.now() < deadline) {
        await sleep(10);
        g = await waveGeometry();
      }
      return g;
    };

    const emptyGeo = await stageDone("");
    check(
      "the waveform canvas fills the 32px strip with no detail line",
      meterFillsWave(emptyGeo),
      `wave=${JSON.stringify(emptyGeo.wave)} meter=${JSON.stringify(emptyGeo.meter)}`
    );

    win.webContents.send("pipeline:status", { status: "empty" });
    await waitForStatus(win, "empty");
    const emptyHintUi = await uiState();
    check(
      "the nothing-heard hint fits two lines with font headroom",
      emptyHintUi.detailText !== "" && fitsTwoLines(emptyHintUi),
      `${JSON.stringify(emptyHintUi.detailText)} ${fitDetail(emptyHintUi)}`
    );

    const oneLine = await stageDone("staged preview");
    check(
      "a one-line detail is vertically centred in the wave strip",
      oneLine.lineCount === 1 && Math.abs(centerOf(oneLine.detail) - centerOf(oneLine.wave)) <= 1,
      fmt(oneLine)
    );
    check(
      "the waveform canvas still fills the strip under a one-line detail",
      meterFillsWave(oneLine) && oneLine.card.height === emptyGeo.card.height,
      `meter=${JSON.stringify(oneLine.meter)} card h=${oneLine.card.height}/${emptyGeo.card.height}`
    );

    // Build a natural sentence that wraps to exactly two lines at the strip's
    // real width and font, instead of guessing how a fixed sentence wraps on
    // each OS. Measured on a detached copy of the detail's text styling so the
    // live element is only ever written through the production status path.
    const twoLineText = await win.webContents.executeJavaScript(`(() => {
      const detail = document.getElementById("detail-text");
      const probe = document.createElement("div");
      const cs = getComputedStyle(detail);
      Object.assign(probe.style, {
        position: "absolute", visibility: "hidden", left: "0", top: "0",
        width: detail.parentElement.getBoundingClientRect().width - 4 + "px",
        font: cs.font, lineHeight: cs.lineHeight, whiteSpace: "normal",
        overflowWrap: "anywhere",
      });
      document.body.appendChild(probe);
      const words = "add a test for the retry path in the auth middleware".split(" ");
      const lineCount = () => {
        const range = document.createRange();
        range.selectNodeContents(probe);
        return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
      };
      let text = "";
      for (let i = 0; i < 200; i++) {
        const next = (text ? text + " " : "") + words[i % words.length];
        probe.textContent = next;
        if (lineCount() > 2) break;
        text = next;
      }
      probe.textContent = text;
      const lines = lineCount();
      probe.remove();
      return lines === 2 ? text : "";
    })()`);
    check(
      "a two-line detail fixture can be built at the strip's width",
      twoLineText.length > 0,
      `chars=${twoLineText.length}`
    );
    const twoLine = await stageDone(twoLineText || "fixture unavailable");
    const inside = (inner, outer) =>
      inner.top >= outer.top - 1 &&
      inner.bottom <= outer.bottom + 1 &&
      inner.left >= outer.left - 1 &&
      inner.right <= outer.right + 1;
    check(
      "a two-line detail fits inside the wave strip",
      twoLine.lineCount === 2 &&
        inside(twoLine.detail, twoLine.wave) &&
        twoLine.linesTop >= twoLine.wave.top - 1 &&
        twoLine.linesBottom <= twoLine.wave.bottom + 1 &&
        twoLine.scrollHeight <= twoLine.clientHeight,
      fmt(twoLine)
    );
    check(
      "a two-line detail is vertically centred in the wave strip",
      twoLine.lineCount === 2 && Math.abs(centerOf(twoLine.detail) - centerOf(twoLine.wave)) <= 1,
      fmt(twoLine)
    );
    check(
      "a two-line detail is fully shown, so it carries no tooltip",
      twoLine.title === "",
      `title=${JSON.stringify(twoLine.title)}`
    );
    check(
      "the waveform canvas still fills the strip under a two-line detail",
      meterFillsWave(twoLine) && twoLine.card.height === emptyGeo.card.height,
      `meter=${JSON.stringify(twoLine.meter)} card h=${twoLine.card.height}/${emptyGeo.card.height}`
    );

    // Longer than two lines: the strip stays fixed and clips whole lines; the
    // full message survives in the text and the tooltip.
    win.webContents.send("pipeline:status", {
      status: "error",
      detail: { message: longMsg },
    });
    await waitForStatus(win, "error");
    const longGeo = await waveGeometry();
    check(
      "a detail longer than two lines stays inside the wave strip",
      inside(longGeo.detail, longGeo.wave) &&
        longGeo.text === longMsg &&
        longGeo.title === longMsg &&
        longGeo.card.height === emptyGeo.card.height,
      fmt(longGeo)
    );

    // The progress track rides along the strip's bottom edge, driven through
    // the real pipeline:progress handler.
    win.webContents.send("pipeline:status", { status: "transcribing" });
    await waitForStatus(win, "transcribing");
    win.webContents.send("pipeline:progress", { phase: "transcribing", fraction: 0.5 });
    let progressGeo = await waveGeometry();
    const progressDeadline = Date.now() + 2000;
    while (!progressGeo.progress && Date.now() < progressDeadline) {
      await sleep(10);
      progressGeo = await waveGeometry();
    }
    const pg = progressGeo.progress;
    check(
      "the progress track spans the strip and sits 1px above its bottom",
      pg !== null &&
        Math.abs(pg.width - progressGeo.wave.width) <= 0.5 &&
        Math.abs(pg.left - progressGeo.wave.left) <= 0.5 &&
        pg.height === 3 &&
        Math.abs(progressGeo.wave.bottom - pg.bottom - 1) <= 0.5 &&
        meterFillsWave(progressGeo) &&
        progressGeo.card.height === emptyGeo.card.height,
      `progress=${JSON.stringify(pg)} wave=${JSON.stringify(progressGeo.wave)}`
    );
    // Leave the card as the checks above found it.
    win.webContents.send("pipeline:status", {
      status: "error",
      detail: { message: longMsg },
    });
    await waitForStatus(win, "error");

    // ---- The update panel's two kinds -------------------------------------
    // Both are painted from an IPC payload the main process builds, so a
    // renderer that dropped the notes list (or the what's-new branch) shows a
    // version number with nothing to say — exactly the gap this feature
    // exists to close. Read as text: the bullets must never become markup,
    // since they arrive from a file fetched off the network.
    const promptState = () =>
      win.webContents.executeJavaScript(`({
        title: document.getElementById("update-title").textContent,
        noteHidden: document.getElementById("update-note").hidden,
        notesHidden: document.getElementById("update-notes").hidden,
        notes: [...document.querySelectorAll("#update-notes li")].map((li) => li.textContent),
        html: document.getElementById("update-notes").innerHTML,
        action: document.getElementById("update-now").textContent,
        outsHidden: document.getElementById("update-outs").hidden,
      })`);

    win.webContents.send("updates:prompt", {
      kind: "update",
      version: "9.9.9",
      current: "9.9.8",
      status: "available",
      method: "install",
      progress: null,
      error: null,
      solo: true,
      notes: ["Paginate the history list", "<b>Not markup</b>"],
      notesMore: 2,
    });
    await sleep(50);
    const availablePrompt = await promptState();
    check(
      "an available update lists what it brings",
      availablePrompt.notesHidden === false &&
        availablePrompt.notes[0] === "Paginate the history list" &&
        availablePrompt.notes[1] === "<b>Not markup</b>" &&
        availablePrompt.notes[2] === "and 2 more changes — see Settings",
      `notes=${JSON.stringify(availablePrompt.notes)}`
    );
    check(
      "release notes are rendered as text, never markup",
      !availablePrompt.html.includes("<b>"),
      `html=${JSON.stringify(availablePrompt.html.slice(0, 80))}`
    );

    // Downloading: the changes are already bought, so the list steps aside for
    // the progress line.
    win.webContents.send("updates:prompt", {
      kind: "update",
      version: "9.9.9",
      current: "9.9.8",
      status: "downloading",
      method: "install",
      progress: { received: 1, total: 2, fraction: 0.5 },
      error: null,
      solo: true,
      notes: ["Paginate the history list"],
      notesMore: 0,
    });
    await sleep(50);
    const downloadingPrompt = await promptState();
    check(
      "the notes step aside once the download starts",
      downloadingPrompt.notesHidden === true,
      `notesHidden=${downloadingPrompt.notesHidden}`
    );

    // What's-new: the card after an update landed — bullets, one way out, and
    // no "stop reminding me" exits, because it is not asking for anything.
    win.webContents.send("updates:prompt", {
      kind: "whatsnew",
      version: "9.9.9",
      current: "9.9.9",
      status: "idle",
      method: "install",
      progress: null,
      error: null,
      solo: true,
      notes: ["Tell people what's new"],
      notesMore: 0,
    });
    await sleep(50);
    const whatsNewPrompt = await promptState();
    check(
      "the what's-new card names the version it just installed",
      whatsNewPrompt.title === "What's new in Earheart 9.9.9" && whatsNewPrompt.notes[0] === "Tell people what's new",
      `title=${JSON.stringify(whatsNewPrompt.title)} notes=${JSON.stringify(whatsNewPrompt.notes)}`
    );
    check(
      "the what's-new card offers one way out and no reminder exits",
      whatsNewPrompt.action === "Got it" && whatsNewPrompt.outsHidden === true && whatsNewPrompt.noteHidden === true,
      `action=${JSON.stringify(whatsNewPrompt.action)} outsHidden=${whatsNewPrompt.outsHidden}`
    );
    win.webContents.send("updates:prompt", null);

    // A real take on a simulated 180 × 32 camera housing. Switch displays
    // without replacing the page or losing the recording.
    nativeTheme.themeSource = "light";
    start(win, 900, null, 300);
    await waitForStatus(win, "recording");
    const checkFit = async (label, camera) => {
      // The card eases to its height, and until then its last line can be cut off.
      const deadline = Date.now() + 2000;
      let issues = await notchLayoutIssues(win, camera);
      while (issues.length && Date.now() < deadline) {
        await sleep(10);
        issues = await notchLayoutIssues(win, camera);
      }
      check(label, !issues.length, issues.join(", "));
    };
    const layout = () =>
      win.webContents.executeJavaScript(`(() => {
        const bounds = id => $(id).getBoundingClientRect();
        const preview = $("transcript");
        return {
          width: innerWidth, height: innerHeight, top: bounds("card").top,
          waveWidth: bounds("meter").width,
          keys: ["pause", "stop", "cancel"].map(id => bounds(id).top),
          controlsBottom: bounds("controls").bottom,
          textTop: bounds("transcript").top, textHeight: preview.clientHeight,
          remaining: preview.scrollHeight - preview.scrollTop - preview.clientHeight,
          scrolled: preview.scrollTop, ink: getComputedStyle($("card")).backgroundColor
        };
      })()`);
    // The Windows taskbar can be dark while the user has chosen light apps.
    const edge = setTaskbar(0x452919);
    await waitFor(() => layout().then((g) => g.width === 426 && g.height === 50), "taskbar dock never settled");
    const base = await layout();
    check(
      "taskbar tint overrides app appearance and reaches the work area edge",
      base.ink === "rgb(25, 41, 69)" && base.controlsBottom === 50 && win.getPosition()[1] + base.height === edge,
      JSON.stringify(base)
    );
    win.webContents.send("pipeline:partial", { kind: "raw", text: "Long live preview ".repeat(80) });
    await waitFor(() => layout().then((g) => g.scrolled > 0 && g.height > 100), "taskbar transcript never appeared");
    const tall = await layout();
    check(
      "taskbar keys stay anchored while the newest three lines scroll above",
      tall.textHeight === 68 &&
        Math.abs(tall.remaining) <= 1 &&
        win.getPosition()[1] + tall.height === edge &&
        tall.keys.every((y, i) => Math.abs(tall.height - y - (base.height - base.keys[i])) < 1),
      JSON.stringify(tall)
    );
    setTaskbar(0xf9ebe2);
    await waitFor(() => layout().then((g) => g.ink === "rgb(226, 235, 249)"), "changed taskbar tint never arrived");
    check(
      "switching taskbar tint preserves live capture and chooses dark text",
      await win.webContents.executeJavaScript(
        '$("card").dataset.status === "recording" && getComputedStyle($("card")).color === "rgb(0, 0, 0)"'
      )
    );
    const lightTaskbarWave = await win.webContents.executeJavaScript("waveColor");
    setTaskbar(0x767676);
    await waitFor(() => layout().then((g) => g.ink === "rgb(118, 118, 118)"), "accent colour never arrived");
    check(
      "a mid-tone accent keeps the partial transcript readable and repaints the waveform",
      (await win.webContents.executeJavaScript('getComputedStyle($("transcript-raw")).color')) === "rgb(0, 0, 0)" &&
        (await win.webContents.executeJavaScript("waveColor")) !== lightTaskbarWave
    );
    win.webContents.send("pipeline:partial", { kind: "raw", text: "" });
    setTaskbar(null);
    const notch = setNotch(true);
    await waitFor(() => layout().then((g) => g.height === 80 && g.width === 388), "the notch bar never settled");
    const docked = await layout();
    check(
      "the waveform uses the space beside Listening and all three keys sit below the camera",
      docked.top === 0 && docked.waveWidth > 80 && docked.keys.every((y) => y >= 32) && docked.ink === "rgb(0, 0, 0)",
      JSON.stringify(docked)
    );
    await checkFit("the clock and indicator flank the camera and the waveform clears Pause", notch);
    win.webContents.send("pipeline:partial", { kind: "raw", text: "Long live preview ".repeat(80) });
    await waitFor(() => layout().then((g) => g.scrolled > 0 && g.height > 80), "the preview never scrolled");
    const grown = await layout();
    if (process.platform === "darwin") {
      const { bounds } = require("electron").screen.getPrimaryDisplay();
      check("the macOS panel stays flush with the screen above the menu bar", win.getPosition()[1] === bounds.y);
    }
    check(
      "the notch holds the controls still and follows the newest three lines",
      grown.top === 0 &&
        grown.textTop === 80 &&
        grown.textHeight === 68 &&
        Math.abs(grown.remaining) <= 1 &&
        grown.keys.every((y, i) => y === docked.keys[i]) &&
        grown.height >= grown.textTop + grown.textHeight,
      JSON.stringify(grown)
    );
    win.webContents.send("record:pause-toggle");
    await waitForStatus(win, "paused");
    win.webContents.send("pipeline:partial", { kind: "raw", text: "" });
    const compact = setNotch(true, 142, 25);
    await waitFor(() => layout().then((g) => g.width === 360 && g.textHeight === 0), "compact layout never settled");
    // Paused capture leaves the timer still, so exercise the widest countdown.
    await win.webContents.executeJavaScript('$("timer").textContent = "−0:59"');
    await checkFit("paused controls and countdown clear a compact camera", compact);

    // Exercise the same drag IPC as a real pointer on the isolated profile.
    const sendDrag = (channel, payload) =>
      win.webContents.executeJavaScript(`earheart.send("${channel}", ${JSON.stringify(payload)})`);
    const hint = () => win.webContents.executeJavaScript('$("notch-hint").innerText');
    const x = compact.x + compact.width / 2;
    await sendDrag("overlay:drag-start", { x, y: compact.y + 40 });
    await sendDrag("overlay:drag", { x, y: compact.y + 250 });
    await waitFor(() => hint().then((s) => s.startsWith("Drag this bar")), "missing dock instruction");
    const floatingHeight = await win.webContents.executeJavaScript('$("notch-hint").offsetHeight');
    await sendDrag("overlay:drag", { x, y: compact.y });
    await waitFor(() => hint().then((s) => s.startsWith("Release to dock")), "missing drop feedback");
    check(
      "the drop cue replaces the instruction without moving the bar",
      floatingHeight > 0 && (await win.webContents.executeJavaScript('$("notch-hint").offsetHeight')) === floatingHeight
    );
    await sendDrag("overlay:drag-end", { cancelled: false });
    await waitFor(() => layout().then((g) => g.width === 360), "dropping on the notch did not dock the bar");
    check("a confirmed drop retires the cue", await win.webContents.executeJavaScript('$("notch-hint").hidden'));

    // Undocking a take longer than the entire work area must leave Done
    // reachable. The floating window can grow only up to the screen cap.
    win.webContents.send("pipeline:partial", { kind: "raw", text: "Long live preview ".repeat(600) });
    await waitFor(() => layout().then((g) => g.scrolled > 0), "the long take never appeared at the notch");
    setNotch(false);
    const heightCap = require("electron").screen.getPrimaryDisplay().workArea.height - 48;
    await waitFor(
      () => layout().then((g) => g.width === 500 && g.height >= heightCap - 1 && g.ink === "rgb(255, 255, 255)"),
      "the light card did not return"
    );
    const floating = await layout();
    check(
      "undocking a long take keeps the latest words and controls in view",
      floating.controlsBottom <= floating.height && floating.scrolled > 0 && Math.abs(floating.remaining) <= 1,
      JSON.stringify(floating)
    );
    const dockCapture = waitForMessage("audio:captured");
    await win.webContents.executeJavaScript('$("stop").click()');
    check("Done still delivers the same take after undocking", (await dockCapture).sid === 900);

    const wide = setNotch(true, 222, 39);
    win.webContents.send("pipeline:status", { status: "transcribing" });
    win.webContents.send("pipeline:progress", { phase: "transcribing", fraction: 0.62 });
    await waitFor(
      () => win.webContents.executeJavaScript('innerWidth === 430 && !$("progress").hidden'),
      "the progress track never appeared"
    );
    await checkFit("the progress track fits between the label and keys below a wide camera", wide);
    // A detail just beyond two lines in the floating strip fits at the notch.
    const preview = `${twoLineText} and run the test`;
    const expanded = await stageDone(preview);
    setNotch(false);
    await waitFor(() => layout().then((g) => g.width === 500), "the floating result did not return");
    const narrowed = await waveGeometry();
    check(
      "undocking adds a tooltip when a previously visible notice becomes clipped",
      expanded.title === "" && narrowed.scrollHeight > narrowed.clientHeight && narrowed.title === preview
    );
    setNotch(true, 142, 25);
    win.webContents.send("pipeline:status", {
      status: "done",
      detail: { method: "clipboard-changed", incomplete: true },
    });
    await waitForStatus(win, "done");
    await waitFor(() => layout().then((g) => g.width === 360), "the compact bar did not return");
    await checkFit("the full clipboard warning fits below the camera on a narrow bar", compact);
    check(
      "the warning wraps into the disabled keys' space without shifting Dismiss",
      await win.webContents.executeJavaScript(`$("status-text").offsetHeight > 18 &&
        $("status-text").getBoundingClientRect().right < $("cancel").getBoundingClientRect().left &&
        $("cancel").getBoundingClientRect().top === 33`)
    );
    setNotch(false);
    setTaskbar(0x452919);
    win.webContents.send("pipeline:status", {
      status: "done",
      detail: { method: "clipboard-changed", incomplete: true, note: "Copy it from the tray menu" },
    });
    await waitFor(() => layout().then((g) => g.width === 426), "the taskbar result never appeared");
    check(
      "the taskbar shows the full incomplete warning and leaves room for the recovery hint",
      await win.webContents.executeJavaScript(`$("status-text").scrollWidth <= $("status-text").clientWidth &&
        $("status-text").textContent.includes("incomplete") && $("detail-text").clientWidth >= 64 &&
        $("cancel").getBoundingClientRect().right <= innerWidth`)
    );
    await checkTaskbarContrast(win);

    // No taskbar, menu bar or Dock in the way. One live take is dropped on every
    // edge of the bare screen in turn, with the pointer's own IPC.
    setTaskbar(null);
    nativeTheme.themeSource = "dark";
    start(win, 901, null, 300);
    await waitForStatus(win, "recording");
    const { workArea: area } = require("electron").screen.getPrimaryDisplay();
    // Everything on the card is inside the window, and nothing overlaps.
    const edgeLayout = () => {
      const { y } = win.getBounds();
      return win.webContents.executeJavaScript(`(() => {
        const box = (id) => $(id).getBoundingClientRect();
        const shown = ["status-dot", "status-text", "timer", "pause", "stop", "cancel", "transcript",
          "detail-text", "destination", "take-note", "take-retry", "take-discard"].filter((id) => box(id).width && box(id).height);
        const clipped = shown.filter((id) => {
          const { left, top, right, bottom } = box(id);
          return left < 0 || top < 0 || right > innerWidth || bottom > innerHeight + 0.5;
        });
        const card = box("card");
        const row = box("controls");
        const text = $("transcript").hidden ? null : box("transcript");
        return {
          edge: document.documentElement.dataset.edge, width: innerWidth, height: innerHeight,
          ink: getComputedStyle($("card")).backgroundColor, clipped,
          card: { top: card.top, bottom: card.bottom, left: card.left, right: card.right },
          keys: ["pause", "stop", "cancel"].map((id) => ${y} + box(id).top),
          words: text && (text.bottom <= row.top + 1 ? "above" : text.top >= row.bottom - 1 ? "below" : "over"),
          textHeight: $("transcript").clientHeight,
          // The card's height has eased to its target and the window fits it.
          settled: Math.abs(card.height - parseFloat($("card").style.height)) < 0.6 &&
            Math.abs(innerHeight - card.height - ($("card").offsetLeft ? 0 : 20)) < 1
        };
      })()`);
    };
    const middle = { x: area.x + area.width / 2, y: area.y + area.height / 2 };
    const reach = { bottom: [0, area.height], top: [0, -area.height], left: [-area.width, 0], right: [area.width, 0] };
    for (const [edge, [dx, dy]] of Object.entries(reach)) {
      win.webContents.send("pipeline:partial", { kind: "raw", text: "" });
      const { x: wx, y: wy, width: ww, height: wh } = win.getBounds();
      await sendDrag("overlay:drag-start", { x: wx + ww / 2, y: wy + wh / 2 });
      await sendDrag("overlay:drag", middle);
      await waitFor(() => layout().then((g) => g.width === 500), `the ${edge} drag never pulled the bar loose`);
      await sendDrag("overlay:drag", { x: middle.x + dx, y: middle.y + dy });
      await waitFor(() => hint().then((s) => s.startsWith("Release to dock at this edge")), `no cue at the ${edge}`);
      await sendDrag("overlay:drag-end", { cancelled: false });
      const side = edge === "left" || edge === "right";
      const [width, height] = side ? [406, 70] : [426, 50];
      await waitFor(
        () => edgeLayout().then((g) => g.edge === edge && g.width === width && g.height === height && g.settled),
        `the bar never docked at the ${edge}`
      );
      const rest = await edgeLayout();
      const at = win.getBounds();
      const gap = {
        bottom: area.y + area.height - at.y - at.height,
        top: at.y - area.y,
        left: at.x - area.x,
        right: area.x + area.width - at.x - at.width,
      }[edge];
      const flush = {
        bottom: rest.card.bottom === height,
        top: rest.card.top === 0,
        left: rest.card.left === 0,
        right: rest.card.right === width,
      }[edge];
      check(
        `${edge}: the bar meets the edge, leaving the last pixels for a hidden taskbar or panel`,
        gap === (process.platform === "darwin" ? 0 : 2) &&
          flush &&
          !rest.clipped.length &&
          rest.ink === "rgb(9, 11, 12)",
        JSON.stringify({ gap, ...rest })
      );
      win.webContents.send("pipeline:partial", { kind: "raw", text: "Long live preview ".repeat(80) });
      await waitFor(() => edgeLayout().then((g) => g.height > height + 60 && g.settled), `no words at the ${edge}`);
      const spoken = await edgeLayout();
      check(
        `${edge}: three lines of words open away from the edge and the keys stay still`,
        spoken.textHeight === 68 &&
          spoken.words === (edge === "top" ? "below" : "above") &&
          !spoken.clipped.length &&
          spoken.keys.every((y, i) => Math.abs(y - rest.keys[i]) < 1),
        JSON.stringify({ rest: rest.keys, ...spoken })
      );
    }
    // High on a side there is room for the words and where they are going.
    win.webContents.send("pipeline:partial", { kind: "raw", text: "" });
    await waitFor(() => edgeLayout().then((g) => g.height === 70 && g.settled), "the side dock never emptied");
    const side = win.getBounds();
    await sendDrag("overlay:drag-start", { x: side.x + 200, y: side.y + 35 });
    await sendDrag("overlay:drag", { x: side.x + 200, y: area.y });
    await sendDrag("overlay:drag-end", { cancelled: false });
    await waitFor(async () => win.getBounds().y < area.y + 200, "the side dock never slid up");
    const high = await edgeLayout();
    win.webContents.send("record:destination", { sid: 901, label: "mail.example.com" });
    win.webContents.send("pipeline:partial", { kind: "raw", text: "Long live preview ".repeat(80) });
    await waitFor(() => edgeLayout().then((g) => g.height > 170 && g.settled), "no destination on the side dock");
    const full = await edgeLayout();
    check(
      "a side dock slid to the top keeps its keys still under the words and destination",
      full.edge === "right" &&
        !full.clipped.length &&
        win.getBounds().y >= area.y &&
        full.keys.every((y, i) => Math.abs(y - high.keys[i]) < 1),
      JSON.stringify({ high: high.keys, ...full })
    );
    const edgeCapture = waitForMessage("audio:captured");
    await win.webContents.executeJavaScript('$("stop").click()');
    check("one take records through all four docks", (await edgeCapture).sid === 901);
    // The bar is at the right edge. Show results there, then at the top.
    for (const edge of ["right", "top"]) {
      if (edge === "top") {
        const { x: wx, y: wy } = win.getBounds();
        await sendDrag("overlay:drag-start", { x: wx + 200, y: wy + 40 });
        await sendDrag("overlay:drag", middle);
        await sendDrag("overlay:drag", { x: middle.x, y: middle.y - area.height });
        await waitFor(() => hint().then((s) => s.startsWith("Release to dock")), "no cue after the take ended");
        await sendDrag("overlay:drag-end", { cancelled: false });
      }
      for (const [name, status] of [
        ["an incomplete paste", { status: "done", detail: { method: "clipboard-changed", incomplete: true } }],
        ["a failed take", { status: "error", detail: { message: "Timed out", failedTake: { expiresInSec: 600 } } }],
      ]) {
        win.webContents.send("pipeline:status", status);
        await waitForStatus(win, status.status);
        await waitFor(() => edgeLayout().then((g) => g.edge === edge && g.settled), `${name} never settled`);
        const result = await edgeLayout();
        check(`${edge}: ${name} fits`, !result.clipped.length, JSON.stringify(result));
      }
    }
    check("no mic errors during the run", micErrors.length === 0, micErrors.join("; "));

    const failed = checks.filter((c) => !c.ok);
    if (failed.length > 0) {
      throw new Error(`${failed.length} check(s) failed`);
    }
    console.log(`[overlay-smoke] all ${checks.length} checks passed`);
    windows.destroyOverlay();
    app.exit(0);
  } catch (err) {
    console.error("[overlay-smoke] failed:", err?.message || err);
    app.exit(1);
  }
});
