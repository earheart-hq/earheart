// Real renderer, controllable main-process transfers: no network or model files.
const windows = require("../main/windows");
const { discardAndCloseSettings } = require("./discard-settings");
const engines = require("../main/engines");
const settings = require("../main/settings");
const { downloadError } = require("../main/util/download-guard");
const { waitForLoad } = require("./wait-for-load");

async function checkWizard({ waitFor, check, invokeHandlers, setDuckingStatus }) {
  const original = { download: engines.download, isInstalled: engines.isInstalled };
  const installed = new Set();
  const active = new Map();
  const starts = [];
  const aborts = [];
  let holdAbort = false;
  const pendingAborts = [];
  const speech = settings.get().stt.builtin.model;
  const cleanup = settings.get().cleanup.builtin.model;
  let win;
  let externalSettings;
  engines.isInstalled = (kind, id) => installed.has(`${kind}:${id}`);
  engines.download = (kind, id, { signal, onProgress }) =>
    new Promise((resolve, reject) => {
      const key = `${kind}:${id}`;
      starts.push(key);
      active.set(key, {
        progress: onProgress,
        finish: () => {
          installed.add(key);
          active.delete(key);
          resolve();
        },
        // Coded as model-manager.js throws it, so windows show its translated text.
        fail: () => {
          active.delete(key);
          reject(downloadError("DOWNLOAD_UNREACHABLE", "Download failed: offline fixture"));
        },
      });
      signal.addEventListener(
        "abort",
        () => {
          const settle = () => {
            aborts.push(key);
            active.delete(key);
            reject(new Error("aborted"));
          };
          if (holdAbort) pendingAborts.push(settle);
          else settle();
        },
        { once: true }
      );
    });
  const js = (code) => win.webContents.executeJavaScript(code, true);
  const open = async () => {
    win = windows.openWizard();
    await waitForLoad(win.webContents);
    await waitFor(
      () => js('import("./wizard.js").then(({ modelStatus, current }) => !!modelStatus && !!current)'),
      "wizard failed to initialize"
    );
  };
  const close = async () => {
    windows.closeWizard();
    await waitFor(() => win.isDestroyed(), "wizard did not close");
  };
  const shot = async (name, target = win) => {
    const dir = process.env.EARHEART_WIZARD_SCREENSHOTS;
    if (!dir) return;
    await waitFor(
      () =>
        target.webContents.executeJavaScript(
          'Array.from(document.querySelectorAll(".dl-fill")).every(f => Math.abs(f.getBoundingClientRect().width - f.parentElement.clientWidth * (parseFloat(f.style.width) || 0) / 100) < 1)'
        ),
      "download bar did not settle for capture"
    );
    await target.webContents.executeJavaScript(
      "new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))"
    );
    require("node:fs").writeFileSync(
      require("node:path").join(dir, `${name}.png`),
      (await target.webContents.capturePage()).toPNG()
    );
  };
  const click = (id) => js(`document.getElementById(${JSON.stringify(id)}).click(); undefined`);
  const until = (expression, message) => waitFor(() => js(expression), message);
  const key = `stt:${speech}`;
  const cleanupKey = `cleanup:${cleanup}`;
  try {
    // A failed startup load leaves the wizard inert with a Retry, never a form
    // that looks usable but does nothing; Retry loads again in place.
    const { ipcMain } = require("electron");
    const realGet = invokeHandlers.get("settings:get");
    ipcMain.removeHandler("settings:get");
    ipcMain.handle("settings:get", () => {
      throw new Error("smoke: settings unavailable");
    });
    let failed;
    try {
      win = windows.openWizard();
      await waitForLoad(win.webContents);
      failed = JSON.parse(
        await until(
          `(() => {
        const alert = document.querySelector(".status.err[role=alert]");
        return alert && JSON.stringify({
          message: alert.textContent,
          inert: document.querySelector("main").inert,
          next: document.getElementById("next").disabled,
          back: document.getElementById("back").disabled,
          retry: [...document.getElementById("next").parentElement.querySelectorAll("button")].some((b) => !b.id && b.textContent === "Retry"),
        });
      })()`,
          "a failed settings:get did not show the load failure"
        )
      );
    } finally {
      ipcMain.removeHandler("settings:get");
      ipcMain.handle("settings:get", realGet);
    }
    check(
      "a failed startup load makes the wizard inert with Next disabled and offers Retry",
      // A rejected call's own text ("Error invoking remote method …" around
      // the handler's raw error) stays out of the page: the generic words.
      failed.message === "Couldn't load setup: Something went wrong. Open the error log from Settings for details." &&
        failed.inert &&
        failed.next &&
        failed.back &&
        failed.retry,
      JSON.stringify(failed)
    );
    check(
      "the failed load left the wizard without settings",
      await js('import("./wizard.js").then(({ current }) => current === null)')
    );
    await js(
      '[...document.getElementById("next").parentElement.querySelectorAll("button")].find((b) => !b.id && b.textContent === "Retry").click(); undefined'
    );
    await until(
      'import("./wizard.js").then(({ modelStatus, current }) => !!modelStatus && !!current)',
      "Retry did not load the wizard"
    );
    const booted = JSON.parse(
      await js(`JSON.stringify({
      alert: !!document.querySelector(".status.err[role=alert]"),
      inert: document.querySelector("main").inert,
      next: document.getElementById("next").disabled,
      step: [...document.querySelectorAll(".step")].findIndex((el) => el.classList.contains("active")),
      hotkey: document.getElementById("hotkey").value,
    })`)
    );
    check(
      "Retry after a failed load boots the wizard normally",
      !booted.alert && !booted.inert && !booted.next && booted.step === 0 && booted.hotkey !== "",
      JSON.stringify(booted)
    );
    await click("next");
    check(
      "Next works after Retry",
      await until(
        '[...document.querySelectorAll(".step")].findIndex((el) => el.classList.contains("active")) === 1',
        "Next did not advance after Retry"
      )
    );
    await close();

    // "Lower other audio while recording" on the microphone step (#365): the
    // saved choice is shown, an unavailable system says so without blocking
    // setup, and what is chosen here is what Finish saves (checked below).
    setDuckingStatus({
      available: false,
      mechanism: null,
      reason: "smoke: no volume tool",
      state: "idle",
      detail: "",
      lastError: "",
      enabled: false,
    });
    const savedAudio = settings.get().audio;
    await open();
    await shot("wizard-preview");
    await js(`window.micChecks=0;
      const openMicrophone=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia=(options)=>{window.micChecks++;return openMicrophone(options);};
      document.querySelectorAll("input[name=example]")[1].click(); undefined`);
    check(
      "the email preview changes without access or downloads",
      (await js('document.getElementById("demo-text").textContent.includes("Sam") && window.micChecks===0')) &&
        starts.length === 0
    );
    await js('document.querySelector("input[name=example]").click(); undefined');
    const speechSummary = await js(`(async()=>{
      const {current}=await import("./wizard.js");
      const previous=current.stt.builtin.model;
      current.stt.builtin.model="fluid-speech-pro-int8";
      document.getElementById("next").click();
      const label=document.getElementById("speech-download-hint").textContent;
      current.stt.builtin.model=previous;
      document.getElementById("back").click();
      return label;
    })()`);
    check(
      "wizard identifies the selected speech model and resource tier",
      speechSummary.includes(engines.registry.getModel("stt", "fluid-speech-pro-int8").label),
      speechSummary
    );
    await click("next");
    const duck = JSON.parse(
      await until(
        `document.querySelector(".step.active")?.id === "step-mic" &&
      document.getElementById("duck-status").textContent.startsWith("Not available") &&
      JSON.stringify({
        checked: document.getElementById("duck-other-audio").checked,
        level: document.getElementById("duck-level").value,
        status: document.getElementById("duck-status").textContent,
        nextEnabled: !document.getElementById("next").disabled,
      })`,
        "microphone step did not show the lower-other-audio status"
      )
    );
    check(
      "microphone step offers lowering other audio with the saved choice",
      duck.checked === (savedAudio.duckOtherAudio === true) && duck.level === String(savedAudio.duckLevelPercent),
      JSON.stringify(duck)
    );
    check(
      "an unavailable system says so on the microphone step and setup continues",
      duck.status === "Not available on this system (smoke: no volume tool). Dictation works as usual." &&
        duck.nextEnabled,
      JSON.stringify(duck)
    );
    check("Input does not open the mic without a request", await js("window.micChecks===0"));
    await js(
      'document.getElementById("mic-device").value=""; document.getElementById("more-input").open=true; document.getElementById("duck-other-audio").click(); document.getElementById("duck-level").value = "35"; undefined'
    );
    // The docs shot shows the choice made, with the line main/ducking/ gives
    // on Linux rather than this fixture's "no volume tool".
    if (process.env.EARHEART_WIZARD_SCREENSHOTS) {
      await js(
        'document.getElementById("duck-status").textContent = "Uses pactl to change the output volume."; undefined'
      );
      await js('document.getElementById("duck-options").scrollIntoView({block:"end"}); undefined');
      await shot("wizard-microphone");
    }

    await js('document.getElementById("more-input").open=false; document.querySelector("main").scrollTop=0; undefined');
    await click("test-mic");
    await waitFor(() => js('document.getElementById("mic-level").value>0.06'), "no sound in microphone check", 400);
    await click("test-mic");
    check(
      "explicit microphone test reports sound and releases the meter",
      await js(
        'document.getElementById("mic-hint").textContent==="Sound detected" && document.getElementById("mic-level").hidden && window.micChecks===1'
      )
    );
    check("wizard does not download before explicit speech consent", starts.length === 0);
    win.setSize(560, 560);
    await until("innerWidth <= 560", "minimum wizard width did not apply");
    check(
      "speech consent fits the minimum window width",
      await js(
        'document.getElementById("next").getBoundingClientRect().right <= innerWidth && document.body.scrollWidth <= innerWidth'
      )
    );
    await shot("wizard-speech-consent-min");
    win.setSize(620, 680);
    await until("innerWidth >= 600", "normal wizard width did not apply");
    await shot("wizard-speech-consent");
    check(
      "speech consent shows catalog size",
      await js('/\\d+(?:\\.\\d+)? (?:MB|GB)/.test(document.getElementById("next").textContent)')
    );
    await click("next");
    await waitFor(() => active.get(key), "speech did not start after consent");
    await shot("wizard-customize");
    check("Customize starts collapsed", await js('!document.getElementById("cleanup-customize").open'));
    await js('document.querySelector("#cleanup-customize summary").focus(); undefined');
    win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Space" });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Space" });
    check(
      "Customize opens from the keyboard",
      await until('document.getElementById("cleanup-customize").open', "Customize did not open")
    );
    await js('document.getElementById("cleanup-customize").open = false; undefined');
    active.get(key).progress({
      received: 250e6,
      total: engines.registry.totalBytes(engines.registry.getModel("stt", speech)),
      fraction: 0.4,
    });
    await click("next");
    await shot("wizard-output");
    await click("next");
    check("cleanup waits behind speech", starts.length === 1);
    check(
      "early speech bytes reach combined total",
      await until(
        'document.getElementById("download-total").textContent.startsWith("250 MB of")',
        "early progress lost"
      )
    );
    await shot("wizard-downloading");
    check("Finish waits for speech", await js('document.getElementById("next").disabled'));
    await click("back");
    await click("back");
    await click("next");
    await click("next");
    check("Back and Next retain the speech transfer", starts.length === 1 && aborts.length === 0);
    active.get(key).finish();
    await waitFor(() => active.get(cleanupKey), "cleanup did not start after speech");
    check(
      "Finish enables while optional cleanup downloads",
      await until('!document.getElementById("next").disabled', "Finish blocked by cleanup")
    );
    check(
      "Finish teaches actual hotkey",
      await js(
        'import("./wizard.js").then(({ current }) => document.getElementById("summary-input").textContent.includes(displayHotkey(current.hotkey)))'
      )
    );
    const cleanupBytes = engines.registry.totalBytes(engines.registry.getModel("cleanup", cleanup));
    active.get(cleanupKey).progress({ received: cleanupBytes / 4, total: cleanupBytes, fraction: 0.25 });
    await shot("wizard-speech-ready");
    check(
      "the summary lists the other-audio choice",
      await js('document.getElementById("summary").textContent.includes("Lowered to 35% while recording")')
    );
    await click("next");
    await until('document.querySelector(".step.active")?.id==="step-practice"', "Practice did not open after saving");
    await shot("wizard-practice");
    // Real Chromium media and worklet using the fake audio device configured
    // by settings-smoke. Only the local model itself is stubbed.
    const { clipboard } = require("electron");
    const history = require("../main/history");
    const usage = require("../main/usage");
    const beforeTake = () => JSON.stringify([history.list(), usage.summary(), clipboard.readText()]);
    const practiceBefore = beforeTake();
    const stt = engines.getSttReadiness,
      clean = engines.getCleanupReadiness,
      transcribe = engines.transcribe;
    let takes = 0;
    try {
      engines.getSttReadiness = () => ({ ok: true });
      engines.getCleanupReadiness = () => ({ ok: false });
      engines.transcribe = async (wav) => {
        if (wav.length <= 44 || wav.toString("ascii", 0, 4) !== "RIFF") throw new Error("Missing practice audio");
        takes++;
        return "A private practice sentence.";
      };
      win.focus();
      await until("document.hasFocus()", "practice window did not receive focus");
      check("a shortcut in the focused wizard is consumed", windows.handleWizardShortcut(true));
      await until('!document.getElementById("pause").hidden', "shortcut did not start practice");
      await click("pause");
      check("practice pauses", await js('document.getElementById("pause").textContent==="Resume"'));
      await click("pause");
      await click("discard");
      check(
        "discarded practice never reaches the model",
        takes === 0 && (await js('document.getElementById("practice-level").hidden'))
      );
      await click("record");
      await waitFor(
        () => js('document.getElementById("practice-level").value>0.06'),
        "no signal from the practice device",
        400
      );
      windows.handleWizardShortcut(true);
      await waitFor(
        () => js('document.getElementById("practice-result").textContent==="A private practice sentence."'),
        "practice did not return its local transcript",
        300
      );
      check(
        "practice returns the raw transcript while cleanup downloads",
        takes === 1 && (await js('document.getElementById("practice-status").textContent.includes("Raw transcript")'))
      );
      check("practice leaves the clipboard, History and usage untouched", practiceBefore === beforeTake());
      await shot("wizard-result");
      await click("discard");
      check("discard clears the result", await js('document.getElementById("practice-result").textContent===""'));
    } finally {
      engines.getSttReadiness = stt;
      engines.getCleanupReadiness = clean;
      engines.transcribe = transcribe;
    }

    await click("show-guide");
    await shot("wizard-guide");
    check(
      "the guide links to every Settings group",
      await js(
        `Array.from(document.querySelectorAll("#guide [data-section]"),el=>el.dataset.section).join(",")==="general,sound,stt,snippets,history,advanced"`
      )
    );
    await js('document.querySelector("[data-section=general]").click(); undefined');
    await waitFor(() => win.isDestroyed(), "Guide did not hand over to Settings");
    check(
      "Finish saves the lower-other-audio choice and level",
      settings.get().audio.duckOtherAudio === true && settings.get().audio.duckLevelPercent === 35,
      JSON.stringify(settings.get().audio)
    );
    check("closing wizard retains optional transfer", active.has(cleanupKey));
    const handoff = windows.openSettings();
    externalSettings = handoff;
    const form = (code) => handoff.webContents.executeJavaScript(code, true);
    await waitFor(
      () =>
        form(
          'import("./settings/state.js").then(({ formReady }) => formReady && !document.getElementById("wizard-banner").hidden && document.querySelector(".tab.active")?.dataset.tab==="dictation")'
        ),
      "saved banner did not initialize"
    );
    check(
      "saved banner teaches committed hotkey without asking to save again",
      await form(
        'import("./settings/state.js").then(({ savedSetup }) => document.getElementById("wizard-saved-message").textContent.includes(displayHotkey(savedSetup.hotkey)) && document.getElementById("wizard-saved-message").textContent.includes("saved"))'
      )
    );
    check(
      "Settings shows the lower-other-audio choice made in setup",
      await form(
        'document.getElementById("duck-other-audio").checked && document.getElementById("duck-level").value === "35"'
      )
    );
    check(
      "saved banner hydrates background progress before another tick",
      await form('document.getElementById("wizard-cleanup-progress").textContent.includes("25%")')
    );
    if (process.env.EARHEART_WIZARD_SCREENSHOTS)
      await form(
        'import("./settings.js").then(({ renderHotkeyStatus }) => { renderHotkeyStatus({ hotkey: { ok: true }, pauseHotkey: { ok: true }, discardHotkey: { ok: true } }); })'
      );
    await shot("settings-saved-setup", handoff);
    await form('document.getElementById("cleanup-prompt").value = "unsaved draft"');
    // M1 (epic #427): edits held only in `current` — a captured hotkey and a
    // snippet added but not yet applied — survive the hand-off too, on screen
    // and in what is applied next.
    await form(`(() => {
      const field = document.getElementById("pause-hotkey");
      field.click();
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "F7", code: "F7", ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
      field.blur();
      const set = (id, value) => { const el = document.getElementById(id); el.value = value; el.dispatchEvent(new Event("input", { bubbles: true })); };
      document.getElementById("snippet-new").click();
      set("snippet-triggers", "handoff trigger");
      set("snippet-content", "Kept through the hand-off");
      document.getElementById("snippet-apply").click();
    })()`);
    const heldBefore = await form(
      'import("./settings.js").then(({ collect }) => JSON.stringify({ pause: collect().pauseHotkey, shown: document.getElementById("pause-hotkey").value }))'
    );
    settings.save({ ...settings.get(), hotkey: "F8" });
    windows.openSettings({ fromWizard: true, section: "stt", model: true });
    await waitFor(
      () => form('document.getElementById("wizard-saved-message").textContent.includes("F8")'),
      "existing Settings did not receive handoff"
    );
    check(
      "existing Settings updates saved hotkey and preserves draft on navigation",
      await form(
        'document.getElementById("cleanup-prompt").value === "unsaved draft" && document.getElementById("hotkey").value === "F8"'
      )
    );
    const held = JSON.parse(
      await form(`import("./settings.js").then(({ collect }) => JSON.stringify({
      pause: collect().pauseHotkey, shown: document.getElementById("pause-hotkey").value,
      snippet: collect().snippets.some((r) => r.content === "Kept through the hand-off"),
      listed: [...document.querySelectorAll("#snippet-list li")].some((li) => li.textContent.includes("handoff trigger")),
    }))`)
    );
    // The edits carried over are then applied (live apply): the hotkey
    // reaches disk once the hand-off has settled.
    await waitFor(() => /F7$/.test(settings.get().pauseHotkey || ""), "the carried-over hotkey was never applied");
    const before = JSON.parse(heldBefore);
    check(
      "the hand-off keeps an unapplied hotkey on screen and applies it, and keeps an unapplied snippet",
      /F7$/.test(held.pause) &&
        held.pause === before.pause &&
        held.shown === before.shown &&
        held.snippet &&
        held.listed &&
        settings.get().pauseHotkey === held.pause,
      JSON.stringify({ before, held })
    );
    await checkHeldEditsHandoff({ form, settings, windows, installed, active, invokeHandlers, check });
    active.get(cleanupKey).finish();

    installed.clear();
    starts.length = 0;
    aborts.length = 0;
    await open();
    check(
      "running setup again keeps the earlier lower-other-audio choice",
      await js(
        'document.getElementById("duck-other-audio").checked && document.getElementById("duck-level").value === "35"'
      )
    );

    await click("next");
    await click("next");
    await waitFor(() => active.get(key), "second speech did not start");
    active.get(key).fail();
    await until(
      'import("./wizard.js").then(({ current, transfer }) => transfer("stt", current.stt.builtin.model).phase === "failed")',
      "early failure lost"
    );
    await click("next");
    await click("next");
    check(
      "early failure renders Retry on final step",
      await js(
        '!![...document.querySelectorAll("#download-list button")].find(b => !b.hidden && b.textContent === "Retry")'
      )
    );
    await js('document.querySelector("#download-list button").click(); undefined');
    await waitFor(() => active.get(key), "Retry did not restart speech");
    check("Retry explicitly starts one new attempt", starts.length === 2);
    holdAbort = true;
    await click("download-later");
    await until(
      'import("./wizard.js").then(({ current, transfer }) => transfer("stt", current.stt.builtin.model).phase === "skipped")',
      "skip not retained"
    );
    await js('document.querySelector("#download-list button").click(); undefined');
    await click("download-later");
    holdAbort = false;
    pendingAborts.splice(0).forEach((settle) => {
      settle();
    });
    await until(
      'import("./wizard.js").then(({ current, transfer }) => !transfer("stt", current.stt.builtin.model).starting)',
      "pending Retry did not settle"
    );
    check("Download later invalidates Retry waiting for old cancellation", starts.length === 2);
    check(
      "Download later preserves unavailable speech and optional cleanup explanations after cancellation",
      await js(
        'document.getElementById("download-list").textContent.includes("dictation won\'t work") && document.getElementById("download-list").textContent.includes("optional") && !document.getElementById("download-list").textContent.includes("Cancelled")'
      )
    );
    await shot("wizard-download-later");
    check("Download later disarms queued cleanup", !active.has(cleanupKey) && starts.every((s) => s === key));
    await click("next");
    await waitFor(() => win.isDestroyed(), "Finish after Download later did not close wizard");
    const missingForm = windows.openSettings();
    externalSettings = missingForm;
    await waitFor(
      () =>
        missingForm.webContents.executeJavaScript(
          'import("./settings/state.js").then(({ formReady }) => formReady && document.getElementById("wizard-banner-title").textContent === "Setup saved.")',
          true
        ),
      "missing speech banner promised readiness"
    );
    check(
      "saved setup with missing speech explains required download",
      await missingForm.webContents.executeJavaScript(
        'document.getElementById("wizard-saved-message").textContent.includes("Download speech")',
        true
      )
    );

    installed.add(key);
    await open();

    await click("next");
    await click("next");
    const alternative = engines.registry.listModels("cleanup").find((m) => m.id !== cleanup).id;
    const chooseCleanup = (id) =>
      js(
        `document.getElementById("cleanup-builtin-model").value = ${JSON.stringify(id)}; document.getElementById("cleanup-builtin-model").dispatchEvent(new Event("change")); undefined`
      );
    await chooseCleanup(alternative);

    check(
      "cleanup consent cost follows the selected catalog model",
      await js(
        'import("./wizard.js").then(({ infoFor }) => document.getElementById("next").textContent.includes(ModelProgress.bytes(infoFor("cleanup", document.getElementById("cleanup-builtin-model").value).bytes)))'
      )
    );
    await click("next");
    await click("next");
    await waitFor(() => active.get(`cleanup:${alternative}`), "alternative cleanup did not start");
    await click("back");
    await click("back");
    await chooseCleanup(cleanup);
    await click("next");
    await click("next");
    await waitFor(() => active.get(cleanupKey), "changed cleanup did not start");
    await click("back");
    await click("back");
    await chooseCleanup(alternative);
    await click("next");
    await click("next");
    await waitFor(() => active.get(`cleanup:${alternative}`), "reselected cancelled cleanup did not restart");
    check(
      "renewed consent restarts reselected cleanup without restarting speech",
      starts.filter((s) => s === `cleanup:${alternative}`).length === 2 && starts.filter((s) => s === key).length === 2
    );
    active.get(`cleanup:${alternative}`).finish();
    await close();

    // Finish setup retries a failed optional cleanup download in the
    // background (no separate Retry click) and commits once, however often
    // it is clicked.
    await open();
    for (let i = 0; i < 4; i++) await click("next");
    await waitFor(() => active.get(cleanupKey), "cleanup did not start on the final step");
    active.get(cleanupKey).fail();
    await until(
      'import("./wizard.js").then(({ transfer }) => transfer("cleanup", document.getElementById("cleanup-builtin-model").value).phase === "failed")',
      "cleanup failure lost"
    );
    check(
      "a failed optional cleanup explains the automatic retry",
      await js('document.getElementById("finish-hint").textContent.includes("Saving retries cleanup")')
    );
    const startsBeforeFinish = starts.length;
    let commits = 0;
    const save = settings.save;
    settings.save = (next) => {
      commits++;
      return save(next);
    };
    try {
      await js(
        'document.getElementById("save-finish").click(); document.getElementById("save-finish").click(); undefined'
      );
      await waitFor(() => win.isDestroyed(), "Finish after a failed cleanup did not close wizard");
    } finally {
      settings.save = save;
    }
    check(
      "Finish setup restarts a failed optional cleanup and saves once",
      starts.slice(startsBeforeFinish).join() === cleanupKey && active.has(cleanupKey) && commits === 1
    );
    // The retry fails while Settings is still loading, before it can hear
    // models:done: the saved-setup banner and the row still report it.
    const retryForm = windows.openSettings({ fromWizard: true });
    active.get(cleanupKey).fail();
    externalSettings = retryForm;
    const retryJs = (code) => retryForm.webContents.executeJavaScript(code, true);
    await waitFor(
      () =>
        retryJs(
          'import("./settings/state.js").then(({ formReady }) => formReady && !document.getElementById("wizard-banner").hidden)'
        ),
      "handoff banner did not initialize"
    );
    // The raw transfer error is for the log; windows show its code's translated text (error-text.js).
    const failedText = JSON.stringify(require("../main/i18n").t("error.downloadUnreachable"));
    check(
      "a background cleanup failure before Settings loads still shows in the banner and row",
      await waitFor(
        () =>
          retryJs(
            `document.getElementById("wizard-cleanup-progress").textContent.includes("Cleanup download failed (" + ${failedText} + ")") && [...document.querySelectorAll("#cleanup-model-manage button")].some((b) => b.textContent === "Retry download") && document.querySelector("#cleanup-model-manage .status").textContent === ${failedText}`
          ),
        "the failed retry was lost in the handoff"
      )
    );
    discardAndCloseSettings();
    await waitFor(() => retryForm.isDestroyed(), "Settings did not close");
    installed.clear();

    // A transfer begun by Settings is adopted, never cancelled by wizard Skip.
    // Use a real Settings renderer because contextBridge is immutable.
    discardAndCloseSettings();
    await new Promise((resolve) => setImmediate(resolve));
    const sw = windows.openSettings();
    externalSettings = sw;
    await waitForLoad(sw.webContents);
    await sw.webContents.executeJavaScript(
      `earheart.invoke("models:download", { kind: "stt", modelId: ${JSON.stringify(speech)} }); undefined`,
      true
    );
    await waitFor(() => active.get(key), "external speech did not start");
    await open();
    await click("skip");
    await click("keep");
    await waitFor(() => win.isDestroyed(), "Skip did not close wizard");
    check("Skip preserves independently started transfer", active.has(key));
    await waitFor(
      () => sw.webContents.executeJavaScript('document.activeElement?.closest("#stt-model-manage") !== null', true),
      "Skip did not focus speech Download"
    );
    check("Skip opens missing speech Download without starting cleanup", !active.has(cleanupKey));
    active.get(key).finish();

    // #373: reproduce Settings → Advanced → wizard, then Save in the still
    // open Settings form before Finish. Ready fixtures keep this independent
    // of transfer timing; both saves use the real controls and IPC handlers.
    installed.add(key);
    installed.add(cleanupKey);
    discardAndCloseSettings();
    await waitFor(() => sw.isDestroyed(), "Settings did not close before concurrent-save check");
    const editor = windows.openSettings();
    externalSettings = editor;
    await waitForLoad(editor.webContents);
    const edit = (code) => editor.webContents.executeJavaScript(code, true);
    await waitFor(
      () => edit('import("./settings/state.js").then(({ formReady }) => formReady)'),
      "concurrent-save Settings did not initialize"
    );
    const openWizard = windows.openWizard;
    let loaded;
    windows.openWizard = (...args) => {
      win = openWizard(...args);
      loaded = waitForLoad(win.webContents);
      return win;
    };
    try {
      await edit('document.getElementById("open-wizard").click(); undefined');
      await waitFor(() => !!loaded, "Advanced did not open the wizard");
      await loaded;
    } finally {
      windows.openWizard = openWizard;
    }
    await until(
      'import("./wizard.js").then(({ current, modelStatus }) => !!current && !!modelStatus)',
      "concurrent-save wizard did not initialize"
    );
    await edit(`document.getElementById("cleanup-prompt").value = "Concurrent Settings prompt #373";
      document.getElementById("idle-unload").value = "9";
      document.getElementById("record-sounds").checked = true;
      import("./settings.js").then((m) => { document.getElementById("save-status").className = "status save-line"; m.applyAgain(); return true; }); undefined`);
    await waitFor(
      () =>
        edit(
          'import("./settings.js").then((m) => document.getElementById("save-status").classList.contains("ok") && !m.saveInFlight())'
        ),
      "concurrent Settings Save did not succeed"
    );
    check(
      "Settings Save commits while the wizard stays open",
      !win.isDestroyed() &&
        settings.get().cleanup.systemPrompt === "Concurrent Settings prompt #373" &&
        settings.get().engines.idleUnloadMinutes === 9
    );
    await click("next");

    await js(
      'document.getElementById("duck-other-audio").checked = true; document.getElementById("duck-level").value = "45"; undefined'
    );
    for (let i = 0; i < 3; i++) await click("next");
    await click("save-finish");
    await waitFor(() => win.isDestroyed(), "concurrent-save Finish did not close wizard");
    const disk = JSON.parse(
      require("node:fs").readFileSync(
        require("node:path").join(require("electron").app.getPath("userData"), "settings.json"),
        "utf8"
      )
    );
    check(
      "Finish keeps concurrent top-level and nested Settings edits on disk",
      disk.engines.idleUnloadMinutes === 9 &&
        disk.cleanup.systemPrompt === "Concurrent Settings prompt #373" &&
        disk.audio.recordSounds === true,
      JSON.stringify({ engines: disk.engines, audio: disk.audio })
    );
    check(
      "Finish still commits the wizard's audio choices",
      disk.audio.duckOtherAudio === true && disk.audio.duckLevelPercent === 45
    );
    // The local models are installed now. Exercise edited drafts and return
    // visits separately from download timing, restoring the profile at the end.
    discardAndCloseSettings();
    await waitFor(() => editor.isDestroyed(), "Settings did not close before checking the guide");
    const savedProfile = settings.get();
    const beforeReruns = starts.length;
    try {
      await open();
      await js('document.querySelectorAll("input[name=example]")[2].click(); undefined');
      await click("next");
      await js('document.getElementById("mic-auto").click(); undefined');
      check(
        "automatic input filters only appear for automatic selection",
        await js('document.getElementById("auto-options").hidden!==document.getElementById("mic-auto").checked')
      );
      await click("next");
      await js('document.querySelector("input[name=style][value=off]").click(); undefined');
      check(
        "Off keeps the note verbatim and drops the cleanup cost",
        await js(`document.getElementById("raw-example").textContent.includes("tickets") &&
        document.getElementById("raw-example").textContent===document.getElementById("style-example").textContent &&
        document.getElementById("cleanup-customize").hidden && !document.getElementById("next").textContent.includes("GB")`)
      );
      await js(`document.querySelector("input[name=style][value=polished]").click();
        document.getElementById("spelling").value="A".repeat(150); undefined`);
      await click("next");
      check(
        "invalid spelling is focused before leaving Words",
        await js('document.activeElement.id==="spelling" && document.getElementById("spelling-error").textContent!==""')
      );
      await js(`document.getElementById("spelling").value="EarheartSmoke";
        document.querySelector("#packs input").checked=false;
        document.querySelector("#packs input").click(); undefined`);
      await click("next");
      await js(`document.querySelector('input[value="clipboard"]').click();
        const line=document.getElementById("single-line");
        line.checked=false; line.click(); undefined`);
      check(
        "the one-line clipboard preview follows both choices",
        await js(
          `document.getElementById("output-label").textContent.includes("clipboard") && !document.getElementById("output-example").textContent.includes("\\n")`
        )
      );
      await click("next");
      await js(
        'document.getElementById("track-usage").checked=false;document.getElementById("keep-history").checked=true;document.querySelector("[data-step=step-words]").click(); undefined'
      );
      check(
        "review edits preserve the words draft",
        await js(
          'document.getElementById("spelling").value==="EarheartSmoke" && document.querySelector("input[name=style]:checked").value==="polished"'
        )
      );
      await click("next");
      check(
        "editing a group returns directly to Review with other choices intact",
        await js(
          'document.querySelector(".step.active").id==="step-finish" && !document.getElementById("track-usage").checked'
        )
      );
      await click("save-finish");
      await waitFor(() => win.isDestroyed(), "Save & finish did not close the wizard");
      const persisted = settings.get();
      check(
        "the personalized local setup is saved",
        persisted.cleanup.style === "polished" &&
          persisted.cleanup.dictionary.includes("EarheartSmoke") &&
          persisted.cleanup.vocabPacks.includes("coding-agents") &&
          persisted.output.mode === "clipboard" &&
          persisted.output.singleLine &&
          !persisted.usage.enabled &&
          persisted.history.enabled
      );
      for (const [section, tab] of Object.entries({
        sound: "sound",
        stt: "models",
        snippets: "words",
        history: "activity",
        advanced: "system",
      })) {
        await open();
        for (let i = 0; i < 5; i++) await click("next");
        await until('document.querySelector(".step.active")?.id==="step-practice"', "could not reach practice");
        await click("show-guide");
        await js(`document.querySelector("[data-section=${section}]").click(); undefined`);
        await waitFor(() => win.isDestroyed(), "the guide link did not close setup");
        const destination = windows.openSettings();
        externalSettings = destination;
        const arrived = await poll(() =>
          destination.webContents.executeJavaScript(`document.querySelector(".tab.active")?.dataset.tab==="${tab}"`)
        );
        check(`guide opens Settings on ${tab}`, !!arrived);
        discardAndCloseSettings();
        await waitFor(() => destination.isDestroyed(), "guide destination stayed open");
      }
      settings.save({
        ...savedProfile,
        stt: { ...savedProfile.stt, engine: "remote" },
        cleanup: { ...savedProfile.cleanup, engine: "remote", style: "custom" },
      });
      await open();
      check(
        "a remote rerun explains data sharing up front",
        await js('document.getElementById("privacy-info").textContent.includes("service")')
      );
      for (let i = 0; i < 4; i++) await click("next");
      check(
        "a remote rerun preserves custom settings and skips practice",
        await js(`document.querySelector("input[name=style]:checked").value==="custom" &&
        document.getElementById("next").textContent.includes("Settings") && document.getElementById("save-finish").hidden`)
      );
      await click("next");
      await waitFor(() => win.isDestroyed(), "remote setup did not finish");
      externalSettings = windows.openSettings();
      await waitFor(
        () =>
          externalSettings.webContents.executeJavaScript(
            'document.querySelector(".tab.active")?.dataset.tab==="models"'
          ),
        "remote rerun did not reach provider settings"
      );
      check(
        "no download or provider switch on rerun",
        starts.length === beforeReruns &&
          settings.get().stt.engine === "remote" &&
          settings.get().cleanup.engine === "remote" &&
          settings.get().cleanup.style === "custom"
      );
      discardAndCloseSettings();
      await waitFor(() => externalSettings.isDestroyed(), "remote Settings stayed open");

      // Save early, before starting either model. A visit to the dialog
      // itself must leave choices untouched and be reversible.
      settings.save(savedProfile);
      installed.clear();
      await open();
      await click("next");
      await click("double-tap");
      await click("skip");
      check(
        "deferring is a choice, not an immediate save",
        (await js('document.getElementById("defer").open')) &&
          settings.get().activationMode === savedProfile.activationMode
      );
      await click("continue");
      await click("skip");
      await click("save-later");
      await waitFor(() => win.isDestroyed(), "early save did not close the wizard");
      externalSettings = windows.openSettings();
      await waitFor(
        () =>
          externalSettings.webContents.executeJavaScript('document.activeElement?.closest("#stt-model-manage")!==null'),
        "early save did not focus the missing speech model"
      );
      check(
        "saving early keeps the new input preference and defers both downloads",
        settings.get().activationMode !== savedProfile.activationMode && starts.length === beforeReruns
      );
      discardAndCloseSettings();
      await waitFor(() => externalSettings.isDestroyed(), "early save Settings stayed open");
    } finally {
      settings.save(savedProfile);
    }
  } finally {
    discardAndCloseSettings();
    if (externalSettings) await waitFor(() => externalSettings.isDestroyed(), "Settings did not close");
    if (win && !win.isDestroyed()) windows.closeWizard();
    pendingAborts.splice(0).forEach((settle) => {
      settle();
    });
    for (const item of active.values()) item.fail();
    await new Promise((resolve) => setImmediate(resolve));
    engines.download = original.download;
    engines.isInstalled = original.isInstalled;
  }
}

// Poll `fn` until it returns something truthy, or give up after `ms` and
// return null: a check, not a throw, so one run reports every failure.
async function poll(fn, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value || Date.now() > end) return value || null;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

// Edits a save holds back stay held through the wizard's hand-off: a list
// that doesn't parse, a core hotkey that couldn't be registered, a built-in
// model still downloading. The wizard's commit broadcasts settings:changed
// before Settings is told to show the setup; that broadcast must not count
// the held edits as saved, or the hand-off reloads them from disk.
async function checkHeldEditsHandoff({ form, settings, windows, installed, active, invokeHandlers, check }) {
  const { ipcMain } = require("electron");
  const realSave = invokeHandlers.get("settings:save");
  const before = settings.get();
  // A pause hotkey on F6 can't be registered: main keeps the working one on
  // disk and answers with the attempt, as for a combination another app holds.
  ipcMain.removeHandler("settings:save");
  ipcMain.handle("settings:save", async (event, request) => {
    const attempted = request?.settings?.pauseHotkey || "";
    if (!/F6$/.test(attempted)) return realSave(event, request);
    const kept = settings.get().pauseHotkey;
    const reply = await realSave(event, { ...request, settings: { ...request.settings, pauseHotkey: kept } });
    if (!reply?.settings) return reply;
    return {
      ...reply,
      settings: { ...reply.settings, pauseHotkey: attempted },
      pauseHotkey: { ok: false, error: "That combination is taken", accelerator: attempted },
    };
  });
  const formState = async () =>
    JSON.parse(
      await form(`import("./settings.js").then(({ collect }) => JSON.stringify({
        aliases: document.getElementById("cleanup-aliases").value,
        dictionary: document.getElementById("cleanup-dictionary").value,
        pause: collect().pauseHotkey,
        model: document.getElementById("stt-builtin-model").value,
        aliasError: !document.getElementById("cleanup-aliases-error").hidden,
        wpm: document.getElementById("typing-wpm").value,
      }))`)
    );
  let model = null;
  try {
    const options = JSON.parse(
      await form(`JSON.stringify([...document.getElementById("stt-builtin-model").options].map((o) => o.value))`)
    );
    model = options.find((id) => id !== before.stt.builtin.model && !installed.has(`stt:${id}`)) || null;
    await form(`(() => {
      const set = (id, value) => {
        const el = document.getElementById(id);
        el.value = value;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      };
      set("cleanup-aliases", "foo ->");
      set("cleanup-dictionary", ${JSON.stringify(`kubectl\n${"x".repeat(400)}`)});
      const pause = document.getElementById("pause-hotkey");
      pause.click();
      pause.dispatchEvent(new KeyboardEvent("keydown", { key: "F6", code: "F6", ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
      pause.blur();
      set("stt-builtin-model", ${JSON.stringify(model)});
      return true;
    })()`);
    // Applied and held: the form was sent, nothing is in flight, and the
    // model's download is running.
    const settled = await poll(() =>
      form(`import("./settings.js").then((m) => m.formSent() && !m.saveInFlight())`).then(
        (sent) => sent && active.has(`stt:${model}`)
      )
    );
    // And a number still being typed (focused, not applied yet): "7" on the
    // way to "70" words per minute.
    const wpmFocused = await form(`(async () => {
      const { activateTab } = await import("./settings.js");
      const field = document.getElementById("typing-wpm");
      activateTab(field.closest(".panel").id.replace(/^tab-/, ""));
      for (let fold = field.closest("details"); fold; fold = fold.parentElement?.closest("details")) fold.open = true;
      field.focus();
      field.value = "7";
      field.dispatchEvent(new InputEvent("input", { bubbles: true }));
      return document.activeElement === field;
    })()`);
    const heldState = await formState();
    const disk = settings.get();
    const heldOnDisk =
      JSON.stringify(disk.cleanup.aliases) === JSON.stringify(before.cleanup.aliases) &&
      JSON.stringify(disk.cleanup.dictionary) === JSON.stringify(before.cleanup.dictionary) &&
      disk.pauseHotkey === before.pauseHotkey &&
      disk.stt.builtin.model === before.stt.builtin.model;
    // The wizard's commit, in its order: the change is broadcast, then
    // Settings is told to show the setup.
    settings.save({ ...settings.get(), hotkey: "F5" });
    windows.openSettings({ fromWizard: true });
    const handedOff = await poll(() =>
      form(`document.getElementById("wizard-saved-message").textContent.includes("F5")`)
    );
    // Still held, and applied again from the hand-off without reaching disk.
    await poll(() => form(`import("./settings.js").then((m) => m.formSent() && !m.saveInFlight())`));
    const after = await formState();
    const diskAfter = settings.get();
    check(
      "the wizard hand-off keeps edits a save held back (a list that doesn't parse, a failed hotkey, a model downloading)",
      Boolean(settled) &&
        Boolean(model) &&
        heldOnDisk &&
        Boolean(handedOff) &&
        after.aliases === "foo ->" &&
        after.dictionary === heldState.dictionary &&
        /F6$/.test(after.pause) &&
        after.model === model &&
        after.aliasError &&
        wpmFocused &&
        after.wpm === "7" &&
        diskAfter.usage.typingWpm === before.usage.typingWpm &&
        JSON.stringify(diskAfter.cleanup.aliases) === JSON.stringify(before.cleanup.aliases) &&
        diskAfter.pauseHotkey === before.pauseHotkey &&
        diskAfter.stt.builtin.model === before.stt.builtin.model,
      JSON.stringify({ settled, model, heldOnDisk, handedOff, wpmFocused, heldState, after })
    );
  } finally {
    ipcMain.removeHandler("settings:save");
    ipcMain.handle("settings:save", realSave);
    // Put the form back as it was, so the checks after this one start clean.
    await form(`(() => {
      const set = (id, value) => {
        const el = document.getElementById(id);
        el.value = value;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      };
      set("cleanup-aliases", ${JSON.stringify(require("../renderer/aliases").formatAliases(before.cleanup.aliases))});
      set("cleanup-dictionary", ${JSON.stringify((before.cleanup.dictionary || []).join("\n"))});
      set("stt-builtin-model", ${JSON.stringify(before.stt.builtin.model)});
      const wpm = document.getElementById("typing-wpm");
      wpm.value = ${JSON.stringify(String(before.usage.typingWpm))};
      wpm.dispatchEvent(new Event("change", { bubbles: true }));
      wpm.blur();
      return true;
    })()`);
    await form(`import("./settings/state.js").then(({ current }) => {
      current.pauseHotkey = ${JSON.stringify(before.pauseHotkey)};
      return import("./settings.js").then((m) => m.applyAgain());
    })`);
    await poll(() => form(`import("./settings.js").then((m) => m.formSent() && !m.saveInFlight())`));
    if (model && active.has(`stt:${model}`)) active.get(`stt:${model}`).finish();
    installed.delete(`stt:${model}`);
    settings.save({ ...settings.get(), hotkey: before.hotkey });
  }

  // A number still being typed, with nothing else pending: the broadcast
  // finds the form matching what was sent (the field is withheld), but it
  // isn't clean, so the hand-off keeps the typing.
  const typed = await form(`(async () => {
    const { activateTab } = await import("./settings.js");
    const field = document.getElementById("typing-wpm");
    activateTab(field.closest(".panel").id.replace(/^tab-/, ""));
    for (let fold = field.closest("details"); fold; fold = fold.parentElement?.closest("details")) fold.open = true;
    field.focus();
    field.value = "8";
    field.dispatchEvent(new InputEvent("input", { bubbles: true }));
    return document.activeElement === field;
  })()`);
  await poll(() => form(`import("./settings.js").then((m) => m.formSent() && !m.saveInFlight())`));
  settings.save({ ...settings.get(), hotkey: "F4" });
  windows.openSettings({ fromWizard: true });
  const handedOff = await poll(() =>
    form(`document.getElementById("wizard-saved-message").textContent.includes("F4")`)
  );
  const shown = await form(`document.getElementById("typing-wpm").value`);
  check(
    "the wizard hand-off keeps a number still being typed",
    typed && Boolean(handedOff) && shown === "8" && settings.get().usage.typingWpm === before.usage.typingWpm,
    JSON.stringify({ typed, handedOff, shown, saved: settings.get().usage.typingWpm })
  );
  await form(`(() => {
    const wpm = document.getElementById("typing-wpm");
    wpm.value = ${JSON.stringify(String(before.usage.typingWpm))};
    wpm.dispatchEvent(new Event("change", { bubbles: true }));
    wpm.blur();
    return true;
  })()`);
  await poll(() => form(`import("./settings.js").then((m) => m.formSent() && !m.saveInFlight())`));
  settings.save({ ...settings.get(), hotkey: before.hotkey });
}

module.exports = { checkWizard };
