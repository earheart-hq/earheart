// Drives the real settings window and verifies the settings-page contract —
// the interaction model text-parsing tests can't reach:
//
//   1. One job page shows at a time and scrolls inside the panel; only the
//      panel scrolls: hidden labels must not create an outer page
//      scrollbar, including at the minimum window size. Every section name
//      main sends lands on the page that now holds it.
//   2. The rail switches pages by click and arrow key, lighting the entry
//      with .active + aria-current="page".
//   3. Clicking a rail entry opens its page at the top and focuses its
//      heading. Search filters rows across pages with rail counts; Esc clears.
//   4. The roving tabindex is seated at load: exactly one index button is a
//      Tab stop before any interaction.
//   5. The update card renders the full release notes, as text, never markup,
//      and clears them when the update does.
//   6. The engine state badge follows the engine radio in both directions, and
//      swaps inside a live region so the privacy consequence is announced.
//   7. Both custom-model sections offer a "Browse Hugging Face" button beside
//      "Find versions".
//   8. A fresh profile preselects the registry's default cleanup model, with its
//      note, in Settings and in the first-run wizard. The default is not the
//      first catalog entry, so a lost `select.value = …` would show another
//      model here instead of passing silently.
//   9. A history entry saved from an interrupted dictation is marked in the
//      list; a normal one isn't. The notification that announced it is long
//      gone by the time History is reopened. Search (#342) filters by any
//      case, says when nothing matches, and an older query's late answer
//      never replaces a newer one's; transcript and query text render as text,
//      never HTML; Delete removes one entry (on disk too) and keeps the rest,
//      and a delete that can't write the file says so on the card and keeps it.
//      The pager pages through the matches only, and deleting the last match
//      on a page lands on the page before it.
//      Kept recordings (17, #343): the Keep recordings switch is off by default
//      and can't be turned on without secure storage, saying why; an entry
//      with a kept recording plays it from a blob with seekable controls,
//      exports the original WAV, and deleting it mid-playback stops the
//      player, revokes its URL and deletes the file.
//  10. A model download keeps progress through redraws, exposes a focused
//      cancel action, handles a download owned by another window, and
//      announces terminal results in the persistent region.
//  11. Wizard-started downloads survive Settings model changes without
//      overwriting a concurrent download's state.
//  12. Failed model removals appear in the row and persistent live region.
//      Removing a model through the real in-page confirmation, with real
//      input events, leaves its dropdown able to open (:open) on every OS.
//  13. A main-side save while the window is open (the tray's output radios,
//      the update prompt's "Don't remind me") shows in the form through
//      settings:changed, without discarding an edit the user hasn't saved,
//      and moves the form's baseline so its next save keeps the change.
//  14. The same for the setup wizard's output step.
//  13. Removing a custom model: the row shows "Removing…" with its buttons
//      disabled while the delete runs; the confirm mentions the downloaded
//      files only for an installed model; a failed delete (installed "Remove" and
//      "Remove from list") shows its error and keeps the entry; removing the
//      selected custom STT and cleanup models leaves each select on the
//      default, and the real Save persists those ids, never "".
//  13. A record or pause hotkey that failed to register at launch shows under
//      its field as soon as Settings opens, before any Save; a failure about an
//      accelerator the field no longer holds stays hidden, unless a failed
//      restore left the saved hotkey unbound.
//  13. "Find versions" on a speech model Earheart can't run (a NeMo Canary
//      repo) shows discovery's explanation as an error and offers no version
//      to add.
//  13. Save clamps the Performance limits (max dictation length, idle unload)
//      to the fields' own ranges, and says so.
//  14. A microphone chosen while permission or device enumeration is pending
//      survives completion (options and labels still refresh), and Save
//      writes that choice to disk; an untouched saved microphone stays put.
//  16. Changes apply live, with no Save or Close button. Choosing a
//      built-in model that isn't downloaded keeps the current one, downloads
//      the chosen one (with the row's progress), and switches when it lands;
//      a failed or cancelled download says so and keeps the previous model;
//      one transfer per model. An interaction that edits nothing saves
//      nothing; a typed change still waiting on its pause is sent on close.
//  15. Each API key field says how the key is stored, matching what real
//      safeStorage reports after `ready`, and a saved key reaches disk as
//      ciphertext that decrypts back to it (secure storage) or, without it
//      (e.g. Linux with no keyring under xvfb), as plaintext — never lost.
//
// Run under Electron:
//
//   xvfb-run -a npx electron scripts/settings-smoke.js --no-sandbox   # Linux
//   npx electron scripts/settings-smoke.js                            # macOS/Win

const { app, session, nativeTheme } = require("electron");
const settings = require("../main/settings");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// A throwaway profile: check 8 needs first-run defaults, and the smoke should
// never read or write a developer's real settings. One directory per checkout,
// wiped at the start of every run: removing it on the way out doesn't work,
// because Chromium writes Local State, Preferences and friends back while it
// shuts down (even after process "exit"), so a per-run directory would pile up
// in the temp dir. Keyed on the checkout so parallel worktrees don't share one.
// Set before anything touches userData (settings.js resolves its path lazily).
const userData = path.join(
  os.tmpdir(),
  `earheart-settings-smoke-${crypto.createHash("sha1").update(__dirname).digest("hex").slice(0, 8)}`
);
fs.rmSync(userData, { recursive: true, force: true });
fs.mkdirSync(userData, { recursive: true });
app.setPath("userData", userData);
// Logs too: on macOS they default outside userData, to the real ~/Library/Logs.
app.setPath("logs", path.join(userData, "logs"));

const windows = require("../main/windows");
const { waitForLoad } = require("./wait-for-load");
const { checkWindowLock } = require("./window-lock-smoke");
const { installPermissionHandler } = require("../main/window-guard");
const history = require("../main/history");
const ipc = require("../main/ipc");
const { userError } = require("../main/error-text");
// A model removal refused because the model is in use, as engines/index.js
// throws it, and the text a window shows for it (en).
const inUseError = () => userError("MODEL_IN_USE", "error.modelInUse");
const IN_USE_TEXT = "This model is in use right now. Try again once the current dictation or test finishes.";
// Keep each invoke handler ipc.init registers, so a check can wrap one (hold
// settings:save's reply open) and put the real one back.
const { ipcMain } = require("electron");
const invokeHandlers = new Map();
const registerHandler = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, handler) => {
  invokeHandlers.set(channel, handler);
  return registerHandler(channel, handler);
};
const engines = require("../main/engines");
// Download failures as model-manager.js throws them: coded, so windows show
// their translated text (error-text.js).
const { downloadError } = require("../main/util/download-guard");
const { registry } = engines;

// The microphone picker calls getUserMedia on focus; the fake device keeps that
// deterministic on headless CI instead of hanging on a permission that will
// never arrive.
app.commandLine.appendSwitch("use-fake-device-for-media-stream");
app.commandLine.appendSwitch("use-fake-ui-for-media-stream");

// Like the tray app (main/main.js), stay alive with no window open: the
// microphone cases close Settings between runs, and Electron's default quit
// would end the smoke with exit 0 before the summary is printed.
app.on("window-all-closed", () => {});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Each read is bounded too: an executeJavaScript whose window is destroyed
// mid-call never settles, and would otherwise hang the run past every check.
async function waitFor(read, message, attempts = 100) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    let timer;
    const value = await Promise.race([
      read(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${message} (a read never settled)`)), 10000);
      }),
    ]).finally(() => clearTimeout(timer));
    if (value) return value;
    await sleep(10);
  }
  throw new Error(message);
}

// Wait for the header's green "Saved", polling against a wall-clock deadline.
// A save that really fails still fails, naming every status it saw: that is
// how the old intermittent failure here was traced to Settings announcing its
// own save's settings:changed echo over "Saved" when the echo landed after
// the reply (fixed in renderer/settings.js, ownSaveEcho). A save is several
// round-trips (models:status, settings:save, hotkey registration), so it gets
// a longer budget than one poll loop on a loaded machine.
async function waitForSaved(win, message, ms = 15000) {
  const run = (code) => win.webContents.executeJavaScript(code, true);
  const seen = [];
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (win.isDestroyed()) throw new Error(`${message}; status: "(window closed)"`);
    const [ok, text] = await waitFor(
      () =>
        run(
          `[document.getElementById("save-status").classList.contains("ok"), document.getElementById("save-status").textContent]`
        ),
      message,
      1
    );
    if (ok) return;
    if (text && seen[seen.length - 1] !== text) seen.push(text);
    await sleep(25);
  }
  const shown = win.isDestroyed() ? "(window closed)" : await run(`document.getElementById("save-status").textContent`);
  throw new Error(`${message}; status: ${JSON.stringify(shown)}; seen: ${JSON.stringify(seen)}`);
}

// A save keeps Settings open (#298): wait for its "Saved", then close the
// window.
async function savedThenClose(win, message) {
  await waitForSaved(win, message);
  await clickClose(win);
}

const { discardAndCloseSettings } = require("./discard-settings");

// There is no Close button any more (changes apply live): close the window
// as the OS frame would. A change still pending is sent as the page unloads.
async function clickClose(win) {
  if (!win.isDestroyed()) win.close();
  await waitFor(() => win.isDestroyed(), "closing did not close Settings");
}

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok });
  const suffix = detail ? ` (${detail})` : "";
  console.log(`[settings-smoke] ${ok ? "ok  " : "FAIL"} ${name}${suffix}`);
}

// Like main.js: a closed window must not quit the app. Without this, a check
// that closes the Settings window by mistake ends the run before the summary,
// and Electron's default quit exits 0 — a silent pass.
app.on("window-all-closed", () => {});

app.whenReady().then(async () => {
  try {
    // Pinned: "system" would resolve from the runner's desktop theme. The
    // light palette is driven explicitly by the theme checks (#348).
    nativeTheme.themeSource = "dark";
    // The shipped permission policy, so the microphone grant below is proven
    // through the same handler the app installs (main/window-guard.js).
    installPermissionHandler(session.defaultSession);
    // As main.js does: keys decrypted (async safeStorage) before any save.
    await settings.init();
    // Saved pause and discard hotkeys, so check 13 can show their launch
    // failures too.
    settings.save({
      ...settings.get(),
      pauseHotkey: "CommandOrControl+Alt+P",
      discardHotkey: "CommandOrControl+Alt+D",
      audio: { ...settings.get().audio, deviceId: "missing-saved-device" },
    });
    // Check 13: the launch registration result main.js would report — both
    // hotkeys failed on the values now saved.
    const launchHotkeyError = "Could not register the record hotkey (smoke)";
    const launchPauseError = "Could not register the pause hotkey (smoke)";
    const launchDiscardError = "Could not register the discard hotkey (smoke)";
    // As main.js wires them (#204): the overlay's handlers, and custom models
    // following the settings.
    windows.init();
    require("../main/engines/catalog").bindCustomModels(settings);
    ipc.init({
      applyHotkeys: () => ({ hotkey: { ok: true }, pauseHotkey: { ok: true } }),
      onSettingsChanged: () => {},
      getHotkeyStatus: () => ({
        hotkey: { ok: false, error: launchHotkeyError, accelerator: settings.get().hotkey },
        pauseHotkey: { ok: false, error: launchPauseError, accelerator: settings.get().pauseHotkey },
        discardHotkey: { ok: false, error: launchDiscardError, accelerator: settings.get().discardHotkey },
      }),
    });
    // main/ducking/index.js answers this in the app; here a fixed "no tool"
    // status checks that Settings says so plainly (the controller's own
    // honesty is unit-tested in test/ducking.test.js).
    let duckingStatus = {
      available: false,
      mechanism: null,
      reason: "smoke: no volume tool",
      state: "idle",
      detail: "",
      lastError: "",
      enabled: false,
    };
    ipcMain.handle("ducking:status", async () => duckingStatus);
    // Handlers main.js registers beside ipc.init (mic-probe #339); the smoke
    // boots only ipc, so stand in with its empty answer.
    // `devices` stands in for the overlay's last labelled enumeration (mics:seen).
    let smokeSeenDevices = [];
    let smokeMicRecords = [];
    ipcMain.handle("mics:classes", async () => ({
      records: smokeMicRecords,
      available: smokeMicRecords.length > 0,
      devices: smokeSeenDevices,
    }));
    const downloads = new Map();
    // Every transfer the engine was asked for, in order (check 16 counts them).
    const downloadCalls = [];
    const installedModels = new Set();
    const isInstalled = engines.isInstalled;
    engines.isInstalled = (kind, modelId) => installedModels.has(`${kind}:${modelId}`) || isInstalled(kind, modelId);
    engines.download = (kind, modelId, { onProgress, signal }) =>
      new Promise((resolve, reject) => {
        downloadCalls.push(`${kind}:${modelId}`);
        signal.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        });
        downloads.set(`${kind}:${modelId}`, {
          resolve: () => {
            installedModels.add(`${kind}:${modelId}`);
            resolve();
          },
          reject,
          onProgress,
        });
      });
    // Usage counts (#347) for the Usage checks, seeded before any window
    // asks main/usage.js for them; its IPC wired as main.js does.
    const usageSmoke = require("./usage-smoke");
    usageSmoke.seedUsage(userData);
    require("../main/usage").init();

    // Two entries for check 9, saved before the window reads them: one
    // delivered whole, one recovered from an interrupted dictation.
    const historyCfg = { enabled: true, limit: 100 };
    history.add({ raw: "whole dictation", text: "whole dictation", cleaned: false }, historyCfg);
    history.add({ raw: "recovered words", text: "recovered words", cleaned: false, incomplete: true }, historyCfg);
    // And two for the search and delete checks: words that look like markup,
    // and words that need Unicode-aware case folding to find.
    const HTML_TEXT = '<img src=x onerror="window.__historyXss=1"><b>bold claim</b>';
    history.add({ raw: HTML_TEXT, text: HTML_TEXT, cleaned: false }, historyCfg);
    history.add({ raw: "École ΟΔΟΣ notes", text: "École ΟΔΟΣ notes", cleaned: false }, historyCfg);

    const win = windows.openSettings();
    await waitForLoad(win.webContents);
    // Let the init IPC round-trips (settings, models, history) settle.
    await sleep(1200);

    const js = (code) => win.webContents.executeJavaScript(code, true);
    // Most checks stub confirmDialog; keep the real one for the check that
    // drives it with real input.
    await js(`window.realConfirmDialog = window.confirmDialog; true`);
    // Model-row helpers: read a row, click one of its buttons by label, pick a
    // model in a select, list the stored custom definitions.
    const rowState = (kind) =>
      js(`JSON.stringify({
      select: document.getElementById(${JSON.stringify(`${kind}-builtin-model`)}).value,
      status: document.querySelector(${JSON.stringify(`#${kind}-model-manage .status`)})?.textContent,
      buttons: [...document.querySelectorAll(${JSON.stringify(`#${kind}-model-manage button`)})].map((b) => b.textContent),
      announcement: document.getElementById("model-dl-announce").textContent,
    })`).then(JSON.parse);
    const clickRowButton = (kind, text) =>
      js(`(() => {
      const button = [...document.querySelectorAll(${JSON.stringify(`#${kind}-model-manage button`)})]
        .find((b) => b.textContent === ${JSON.stringify(text)});
      if (!button) return false;
      button.click();
      return true;
    })()`);
    const selectModel = (kind, modelId) =>
      js(`(() => {
      const select = document.getElementById(${JSON.stringify(`${kind}-builtin-model`)});
      select.value = ${JSON.stringify(modelId)};
      select.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    const definitionIds = () => (settings.get().customModels || []).map((m) => m.id);

    for (const kind of ["stt", "cleanup"]) {
      const options = await js(
        `Array.from(document.getElementById(${JSON.stringify(`${kind}-builtin-model`)}).options, o => ({ id: o.value, label: o.textContent }))`
      );
      check(
        `${kind} selector shows the tier and model name for every built-in`,
        registry.listModels(kind).every((m) => options.some((o) => o.id === m.id && o.label === m.label))
      );
    }
    await selectModel("stt", "fluid-speech-pro-int8");
    check(
      "Fluid Speech Pro is selectable by its full label",
      (await js(`document.getElementById("stt-builtin-model").selectedOptions[0].textContent`)) ===
        registry.getModel("stt", "fluid-speech-pro-int8").label
    );
    await selectModel("stt", registry.DEFAULT_STT_MODEL);

    // 15. API key storage note and the on-disk form of a saved key.
    const keyStorage = settings.keyStorage();
    const keyNotes = JSON.parse(
      await js(`JSON.stringify({
      stt: document.getElementById("stt-key-storage").textContent,
      cleanup: document.getElementById("cleanup-key-storage").textContent,
    })`)
    );
    const expectedNote = keyStorage.secure ? /^Saved encrypted/ : /^Saved unencrypted/;
    check(
      "each API key field says how the key is stored",
      expectedNote.test(keyNotes.stt) && expectedNote.test(keyNotes.cleanup),
      `${JSON.stringify(keyStorage)} ${JSON.stringify(keyNotes)}`
    );
    const smokeKey = "sk-settings-smoke-key";
    const beforeKey = settings.get();
    const withSmokeKey = { ...beforeKey, stt: { ...beforeKey.stt, apiKey: smokeKey } };
    // As the form commit does: the key encrypted (async) before the save.
    await settings.sealKeys(withSmokeKey);
    settings.save(withSmokeKey);
    const storedStt = JSON.parse(fs.readFileSync(path.join(userData, "settings.json"), "utf8")).stt;
    const { safeStorage } = require("electron");
    const onDiskOk = keyStorage.secure
      ? !JSON.stringify(storedStt).includes(smokeKey) &&
        (await safeStorage.decryptStringAsync(Buffer.from(storedStt.apiKeyEncrypted, "base64"))).result === smokeKey
      : storedStt.apiKey === smokeKey && !("apiKeyEncrypted" in storedStt);
    check(
      keyStorage.secure
        ? "a saved API key is ciphertext on disk and decrypts back"
        : "without secure storage a saved API key stays usable in plaintext",
      onDiskOk && settings.get().stt.apiKey === smokeKey,
      `backend=${keyStorage.backend}`
    );
    // Ciphertext the deprecated sync encryptString wrote before Electron 45
    // still decrypts with the async API. On Linux without a keyring that was
    // Chromium's "v10" format (AES-128-CBC under its fixed "peanuts" key),
    // which the async encryptor still writes there too.
    if (process.platform === "linux" && keyStorage.backend === "basic_text") {
      const legacy = await safeStorage.decryptStringAsync(Buffer.from("djEwifdJMBTm6Jqwl+TUAIFPTA==", "base64"));
      check(
        "a key the sync safeStorage API wrote decrypts with the async one",
        legacy.result === "sk-legacy-sync",
        JSON.stringify(legacy)
      );
    }
    // The window learns only that a key is set, never the key itself.
    const seen = await js(`earheart.invoke("settings:get").then((data) => JSON.stringify(data))`);
    check(
      "settings:get tells the window a key is set without sending the key",
      !seen.includes(smokeKey) && JSON.parse(seen).keys?.stt === true
    );
    // An untouched key field saves as "keep the saved key".
    // (The form's own request, without Save's model-download step.)
    await js(`(async () => {
      const { collect, clearedKeys } = await import("./settings.js");
      const { baseline } = await import("./settings/state.js");
      await earheart.invoke("settings:save", { settings: collect(), baseline, clearKeys: clearedKeys() });
      return true;
    })()`);
    check("saving the form with an empty key field keeps the saved key", settings.get().stt.apiKey === smokeKey);
    const urlWarning = await js(`(() => {
      const url = document.getElementById("stt-url");
      url.value = "http://192.168.1.20:8484/v1";
      url.dispatchEvent(new Event("input", { bubbles: true }));
      const remote = !document.getElementById("stt-url-warning").hidden;
      url.value = "http://127.0.0.1:8484/v1";
      url.dispatchEvent(new Event("input", { bubbles: true }));
      return remote && document.getElementById("stt-url-warning").hidden;
    })()`);
    check("a plain-http address on another computer shows a warning, a local one doesn't", urlWarning);

    // The window lock: Settings stays on its page and its bridge carries only
    // its own channels (main/window-guard.js, preload.js roles).
    await checkWindowLock(win, {
      role: "settings",
      refused: { method: "on", channel: "record:start" },
      allowed: { method: "on", channel: "history:changed" },
      check,
    });

    // 13. Registration status on open, before any Save.
    const hotkeyRows = JSON.parse(
      await js(`JSON.stringify({
      record: document.getElementById("hotkey-status").textContent,
      pause: document.getElementById("pause-hotkey-status").textContent,
      discard: document.getElementById("discard-hotkey-status").textContent,
      discardField: document.getElementById("discard-hotkey").value,
    })`)
    );
    check(
      "a hotkey that failed at launch shows under its field on open",
      hotkeyRows.record === launchHotkeyError,
      JSON.stringify(hotkeyRows)
    );
    check(
      "a pause hotkey that failed at launch shows under its field on open",
      hotkeyRows.pause === launchPauseError,
      JSON.stringify(hotkeyRows)
    );
    check(
      "the saved discard hotkey and its launch failure show under its field on open",
      hotkeyRows.discardField === (process.platform === "darwin" ? "Cmd+Option+D" : "Ctrl+Alt+D") &&
        hotkeyRows.discard === launchDiscardError,
      JSON.stringify(hotkeyRows)
    );
    // A failure about an accelerator the field no longer holds (a rejected
    // save, since undone) stays hidden.
    const staleRow = await js(`(async () => {
      const { renderHotkeyStatus } = await import("./settings.js");
      renderHotkeyStatus({
        hotkey: { ok: true },
        pauseHotkey: { ok: false, error: "stale pause failure", accelerator: "Alt+F12" },
      });
      return document.getElementById("pause-hotkey-status").textContent;
    })()`);
    check(
      "a failure about an accelerator no longer in the field stays hidden",
      staleRow === "",
      JSON.stringify(staleRow)
    );
    // A bound voice command hotkey can carry a warning, shown without the
    // error styling.
    const warningRow = await js(`(async () => {
      const { renderHotkeyStatus } = await import("./settings.js");
      renderHotkeyStatus({ hotkey: { ok: true }, commandsHotkey: { ok: true, warning: "Enter-to-stop is skipped" } });
      const row = document.getElementById("commands-hotkey-status");
      const seen = { text: row.textContent, err: row.classList.contains("err") };
      renderHotkeyStatus(null);
      return seen;
    })()`);
    check(
      "a command hotkey warning shows under its field, not as an error",
      warningRow.text === "Enter-to-stop is skipped" && !warningRow.err,
      JSON.stringify(warningRow)
    );
    // A failed swap whose rollback also failed leaves the saved hotkey unbound:
    // the result names the attempted accelerator, the field shows the saved
    // one, and the error must still show (hotkeys.js marks it unbound).
    const unboundRow = await js(`(async () => {
      const { renderHotkeyStatus } = await import("./settings.js");
      renderHotkeyStatus({
        hotkey: { ok: false, unbound: true, error: "record hotkey is now unbound", accelerator: "Alt+F11" },
        pauseHotkey: { ok: true },
      });
      const text = document.getElementById("hotkey-status").textContent;
      renderHotkeyStatus(null);
      return text;
    })()`);
    check(
      "a hotkey left unbound by a failed restore shows on reopen",
      unboundRow === "record hotkey is now unbound",
      JSON.stringify(unboundRow)
    );

    // 1. One page at a time: the Words page (the tallest) scrolls inside
    // main, and only the active page shows.
    const layout = JSON.parse(
      await js(`
        (async () => {
          const { activateTab } = await import("./settings.js");
          activateTab("words");
          const host = document.querySelector("main");
          const shown = [...document.querySelectorAll(".panel")].filter(
            (p) => getComputedStyle(p).display !== "none"
          ).map((p) => p.id);
          return JSON.stringify({
            scrollable: host.scrollHeight > host.clientHeight,
            shown,
          });
        })();
      `)
    );
    check("the page scrolls inside the settings panel", layout.scrollable);
    check(
      "only the active page shows",
      layout.shown.length === 1 && layout.shown[0] === "tab-words",
      JSON.stringify(layout.shown)
    );
    const originalSize = win.getSize();
    for (const [width, height] of [
      [772, 780],
      [755, 740],
      [560, 480],
    ]) {
      win.setSize(width, height);
      await js(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`);
      const bounds = await js(`(() => {
        const host = document.querySelector("main");
        const root = document.scrollingElement;
        const header = document.querySelector("header");
        host.style.scrollBehavior = "auto";
        host.scrollTop = host.scrollHeight;
        window.scrollTo(0, root.scrollHeight);
        const result = {
          pageOverflow: root.scrollHeight - root.clientHeight,
          pageScroll: window.scrollY,
          panelScroll: host.scrollTop,
          headerTop: header.getBoundingClientRect().top,
          mainBottom: host.getBoundingClientRect().bottom,
          viewport: innerHeight,
          horizontalOverflow: root.scrollWidth - root.clientWidth,
        };
        // When the page itself overflows, say what is doing it: the body's own
        // height, and any element reaching past the viewport outside a scroller.
        if (result.pageOverflow > 0) {
          result.bodyHeight = document.body.getBoundingClientRect().height;
          result.escaping = [...document.querySelectorAll("body *")]
            .filter((el) => {
              const box = el.getBoundingClientRect();
              if (!box.height || box.bottom + window.scrollY <= innerHeight + 1) return false;
              for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
                if (/auto|scroll|hidden/.test(getComputedStyle(p).overflowY)) return false;
              }
              return true;
            })
            .slice(0, 6)
            .map((el) => el.tagName + "#" + el.id + "." + el.className + " " + getComputedStyle(el).position +
              " h=" + Math.round(el.getBoundingClientRect().height));
        }
        host.scrollTop = 0;
        host.style.scrollBehavior = "";
        return result;
      })()`);
      check(
        `only the settings panel scrolls at ${width}×${height}`,
        bounds.pageOverflow === 0 &&
          bounds.pageScroll === 0 &&
          bounds.panelScroll > 0 &&
          bounds.headerTop === 0 &&
          Math.abs(bounds.mainBottom - bounds.viewport) < 1 &&
          bounds.horizontalOverflow === 0,
        JSON.stringify(bounds)
      );
    }
    win.setSize(...originalSize);
    await js(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`);
    // The rail switches pages, and every section name main sends lands on
    // the page (and group) that now holds it.
    const pageSwitch = await js(`(async () => {
      const { activateTab, openSection } = await import("./settings.js");
      const shownPage = () => [...document.querySelectorAll(".panel")].filter((p) => !p.hidden).map((p) => p.id).join(",");
      document.querySelector('.tab[data-tab="models"]').click();
      const clicked = { page: shownPage(), tab: document.querySelector(".tab.active").dataset.tab };
      const places = {};
      for (const section of ["general", "live", "stt", "cleanup", "snippets", "history", "usage", "advanced"]) {
        openSection(section);
        places[section] = shownPage();
      }
      activateTab("dictation");
      return { clicked, places };
    })()`);
    check(
      "clicking a rail entry shows only that page",
      pageSwitch.clicked.page === "tab-models" && pageSwitch.clicked.tab === "models",
      JSON.stringify(pageSwitch.clicked)
    );
    check(
      "old section names land on their new pages",
      JSON.stringify(pageSwitch.places) ===
        JSON.stringify({
          general: "tab-dictation",
          live: "tab-dictation",
          stt: "tab-models",
          cleanup: "tab-models",
          snippets: "tab-words",
          history: "tab-activity",
          usage: "tab-activity",
          advanced: "tab-system",
        }),
      JSON.stringify(pageSwitch.places)
    );
    await js(`import("./settings.js").then((m) => (m.activateTab("sound"), true))`);
    await js(`document.getElementById("mic-device").focus(); true`);
    await waitFor(
      () => js(`document.getElementById("mic-device-status").textContent !== ""`),
      "focusing the microphone picker did not discover devices"
    );
    const microphone = JSON.parse(
      await js(`JSON.stringify({
      value: document.getElementById("mic-device").value,
      label: document.querySelector('#mic-device option[value="missing-saved-device"]')?.textContent,
      notice: document.getElementById("mic-device-status").textContent,
      inUse: document.getElementById("mic-in-use-name").textContent,
      inUseNote: document.getElementById("mic-in-use-note").textContent,
    })`)
    );
    check(
      "unavailable saved microphone remains selected and explains fallback",
      microphone.value === "missing-saved-device" &&
        microphone.label === "Configured microphone (not connected)" &&
        microphone.notice.includes("temporarily use the system default") &&
        microphone.notice.includes("selection stays saved") &&
        microphone.inUse === "System default" &&
        microphone.inUseNote === "Your saved microphone isn't connected.",
      JSON.stringify(microphone)
    );
    // The saved device is plugged back in: Settings stops calling it missing
    // once its window regains focus.
    const reconnected = JSON.parse(
      await js(`(async () => {
        const real = navigator.mediaDevices.enumerateDevices.bind(navigator.mediaDevices);
        navigator.mediaDevices.enumerateDevices = async () => [
          ...(await real()),
          { kind: "audioinput", deviceId: "missing-saved-device", label: "Desk Mic", groupId: "g-desk" },
        ];
        window.dispatchEvent(new Event("focus"));
        for (let i = 0; i < 100 && document.getElementById("mic-device-status").textContent; i++) {
          await new Promise((r) => setTimeout(r, 20));
        }
        delete navigator.mediaDevices.enumerateDevices;
        return JSON.stringify({
          label: document.querySelector('#mic-device option[value="missing-saved-device"]')?.textContent,
          notice: document.getElementById("mic-device-status").textContent,
          inUse: document.getElementById("mic-in-use-name").textContent,
          inUseNoteHidden: document.getElementById("mic-in-use-note").hidden,
        });
      })()`)
    );
    check(
      "a reconnected saved microphone is no longer reported missing",
      reconnected.label === "Desk Mic" &&
        reconnected.notice === "" &&
        reconnected.inUse === "Desk Mic" &&
        reconnected.inUseNoteHidden === true,
      JSON.stringify(reconnected)
    );
    const ducking = JSON.parse(
      await js(`JSON.stringify({
      checked: document.getElementById("duck-other-audio").checked,
      level: document.getElementById("duck-level").value,
      status: document.getElementById("duck-status").textContent,
      card: document.getElementById("duck-other-audio").closest(".group").querySelector(".group-title").textContent,
      tab: document.getElementById("duck-other-audio").closest(".panel").id,
    })`)
    );
    // Its own card in General, named for what people look for (#365), not
    // tucked into the Microphone card.
    check(
      "lower-other-audio has its own Background audio group on the Microphone & sound page",
      ducking.card === "Background audio" && ducking.tab === "tab-sound",
      JSON.stringify(ducking)
    );
    check(
      "lower-other-audio is off by default, at 20%, and says plainly when it is unavailable",
      ducking.checked === false &&
        ducking.level === "20" &&
        ducking.status.includes("Not available on this system (smoke: no volume tool)") &&
        ducking.status.includes("Dictation works as usual"),
      JSON.stringify(ducking)
    );
    // The line follows the controller while Settings stays open (a take
    // starting or ending must not leave yesterday's "lowered" on screen).
    duckingStatus = { ...duckingStatus, available: true, mechanism: "pactl", reason: "", state: "lowered" };
    let liveDuck = "";
    for (let i = 0; i < 40 && !liveDuck.includes("lowered right now"); i++) {
      await new Promise((r) => setTimeout(r, 100));
      liveDuck = await js(`document.getElementById("duck-status").textContent`);
    }
    check(
      "the lower-other-audio status line follows the controller while Settings is open",
      liveDuck === "Other audio is lowered right now.",
      JSON.stringify(liveDuck)
    );

    // 9. The incomplete marker, and only on the incomplete entry.
    const historyRows = JSON.parse(
      await js(`
        JSON.stringify([...document.querySelectorAll("#history-list li")].map((li) => ({
          text: li.querySelector(".text").textContent,
          meta: li.querySelector(".meta").textContent,
        })));
      `)
    );
    const incompleteRow = historyRows.find((r) => r.text === "recovered words");
    const wholeRow = historyRows.find((r) => r.text === "whole dictation");
    check(
      "an interrupted dictation is marked in History",
      !!incompleteRow && /incomplete/i.test(incompleteRow.meta),
      `meta=${JSON.stringify(incompleteRow?.meta)}`
    );
    check(
      "a complete dictation carries no such mark",
      !!wholeRow && !/incomplete/i.test(wholeRow.meta),
      `meta=${JSON.stringify(wholeRow?.meta)}`
    );

    // 9 (cont.). A Clear history whose delete fails (#287) says so and keeps the
    // rows, through the real handler and history module: only the unlink is
    // made to fail, as a file locked by an antivirus scan would.
    const realUnlink = fs.unlinkSync;
    fs.unlinkSync = (file, ...rest) => {
      if (String(file).endsWith("history.json")) {
        throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
      }
      return realUnlink(file, ...rest);
    };
    let failedClear;
    try {
      await js(
        `window.confirmDialog = async (m) => ((window.lastConfirm = m), true); document.getElementById("history-clear").click(); true`
      );
      failedClear = await waitFor(
        () =>
          js(`(() => {
          const status = document.getElementById("history-clear-status");
          return !status.hidden && JSON.stringify({
            status: status.textContent,
            rows: document.querySelectorAll("#history-list li").length,
          });
        })()`),
        "a failed Clear history never said so"
      ).then(JSON.parse);
    } finally {
      fs.unlinkSync = realUnlink;
    }
    check(
      "a Clear history that can't delete the file says so and keeps the transcripts",
      /still on this computer/.test(failedClear.status) &&
        /\(EPERM\)/.test(failedClear.status) &&
        /settings folder/.test(failedClear.status) &&
        !/history\.json/.test(failedClear.status) &&
        failedClear.rows === historyRows.length &&
        history.list().length === historyRows.length,
      JSON.stringify(failedClear)
    );
    // Clear history deletes every kept recording too (main/ipc.js): the
    // question says so before anything goes.
    const clearQuestion = await js(`window.lastConfirm`);
    check(
      "the Clear history confirmation says kept recordings are deleted too",
      clearQuestion === "Clear all saved transcriptions and any kept recordings? This can't be undone.",
      JSON.stringify(clearQuestion)
    );

    // 9 (cont.). Transcript text is text: the markup-looking entry made no
    // element and ran nothing.
    const htmlRow = JSON.parse(
      await js(`JSON.stringify({
      text: [...document.querySelectorAll("#history-list .text")].map((el) => el.textContent),
      elements: document.querySelectorAll("#history-list img, #history-list b").length,
      ran: window.__historyXss === 1,
    })`)
    );
    check(
      "a transcript that looks like HTML is shown as its literal words",
      htmlRow.text.includes(HTML_TEXT) && htmlRow.elements === 0 && !htmlRow.ran,
      JSON.stringify(htmlRow)
    );

    // 9 (cont.). Search, through the real handler and history module.
    const historyView = () =>
      js(`JSON.stringify({
      value: document.getElementById("history-search").value,
      rows: [...document.querySelectorAll("#history-list li")].map((li) => (li.querySelector(".text") || li).textContent),
      elements: document.querySelectorAll("#history-list b, #history-list img").length,
      pager: !document.getElementById("history-pager").hidden,
    })`).then(JSON.parse);
    const searchFor = (query) =>
      js(`(() => {
      const field = document.getElementById("history-search");
      field.value = ${JSON.stringify(query)};
      field.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`);
    const showing = async (want, message) => {
      let last;
      await waitFor(async () => {
        last = await historyView();
        return JSON.stringify(last.rows) === JSON.stringify(want);
      }, message);
      return last;
    };
    await searchFor("éCOLE οδοσ");
    const found = await showing(["École ΟΔΟΣ notes"], "a Unicode, any-case search never narrowed the list");
    check("a search in another case, outside ASCII, finds the entry", !found.pager, JSON.stringify(found));
    const NO_MATCH = "<b>no such words</b>";
    await searchFor(NO_MATCH);
    const none = await showing([`No transcriptions match “${NO_MATCH}”.`], "a search with no match never said so");
    check(
      "a search with no match says so, with the query as text",
      none.elements === 0 && !none.pager,
      JSON.stringify(none)
    );

    // An older query's answer that arrives last must not replace a newer one's.
    const realSearch = invokeHandlers.get("history:search");
    let releaseSlow;
    const slowHeld = new Promise((resolve) => (releaseSlow = resolve));
    ipcMain.removeHandler("history:search");
    registerHandler("history:search", async (event, request) => {
      const answer = await realSearch(event, request);
      if (request?.query === "whole") await slowHeld;
      return answer;
    });
    let stale;
    try {
      await searchFor("whole");
      await sleep(300); // past the debounce: the "whole" request is in flight
      await searchFor("recovered");
      await showing(["recovered words"], "the newer search never drew");
      releaseSlow();
      await sleep(300);
      stale = await historyView();
    } finally {
      releaseSlow();
      ipcMain.removeHandler("history:search");
      registerHandler("history:search", realSearch);
    }
    check(
      "a slow answer for an older search never replaces the newer one",
      stale.value === "recovered" && JSON.stringify(stale.rows) === JSON.stringify(["recovered words"]),
      JSON.stringify(stale)
    );
    await searchFor("");
    await showing(
      ["École ΟΔΟΣ notes", HTML_TEXT, "recovered words", "whole dictation"],
      "clearing the search never listed everything"
    );

    // L2 (epic #427): the list is rebuilt after every dictation; keyboard
    // focus on a card's control stays on that control. History is on the
    // Activity page: show it, so its controls can take focus.
    await js(`(async () => {
      const { activateTab } = await import("./settings.js");
      activateTab("activity");
      const li = [...document.querySelectorAll("#history-list li")].find((row) => row.querySelector(".text")?.textContent === "recovered words");
      li.__beforeRebuild = true;
      li.querySelector("button.copy").focus();
      return true;
    })()`);
    win.webContents.send("history:changed", { updated: true });
    const refocused = JSON.parse(
      await waitFor(
        () =>
          js(`(() => {
      const li = [...document.querySelectorAll("#history-list li")].find((row) => row.querySelector(".text")?.textContent === "recovered words");
      if (!li || li.__beforeRebuild) return false;
      const active = document.activeElement;
      return JSON.stringify({ inCard: li.contains(active), className: active?.className, tag: active?.tagName });
    })()`),
        "History never redrew after history:changed"
      )
    );
    check(
      "a History redraw keeps keyboard focus on the same control of the same entry",
      refocused.inCard && refocused.className === "copy",
      JSON.stringify(refocused)
    );

    // 9 (cont.). Delete one entry: gone from the list and the file, the rest kept.
    const deleteRow = (text) =>
      js(`(() => {
      window.confirmDialog = async (m) => ((window.lastConfirm = m), true);
      const li = [...document.querySelectorAll("#history-list li")].find((row) => row.querySelector(".text")?.textContent === ${JSON.stringify(text)});
      li.querySelector("button.delete").focus();
      li.querySelector("button.delete").click();
      return true;
    })()`);
    await deleteRow(HTML_TEXT);
    const afterDelete = await showing(
      ["École ΟΔΟΣ notes", "recovered words", "whole dictation"],
      "a deleted entry stayed in the list"
    );
    const focusAfterDelete = JSON.parse(
      await waitFor(
        () =>
          js(`(() => {
      const active = document.activeElement;
      const li = active?.closest("#history-list li");
      return active !== document.body && JSON.stringify({ text: li?.querySelector(".text")?.textContent ?? null, tag: active.tagName, id: active.id });
    })()`),
        "focus fell to the page after a Delete"
      ).catch(() => "{}")
    );
    check(
      "after a Delete, focus moves to the entry now in its place",
      focusAfterDelete.text === "recovered words" && focusAfterDelete.tag === "BUTTON",
      JSON.stringify(focusAfterDelete)
    );
    await sleep(50);
    const onDisk = JSON.parse(fs.readFileSync(path.join(app.getPath("userData"), "history.json"), "utf8")).map(
      (e) => e.text
    );
    check(
      "Delete removes one entry, on disk too, and keeps its neighbours",
      JSON.stringify(onDisk) === JSON.stringify(afterDelete.rows),
      JSON.stringify({ onDisk, rows: afterDelete.rows })
    );
    const plainQuestion = await js(`window.lastConfirm`);
    check(
      "deleting an entry with no kept recording asks about the transcription alone",
      plainQuestion === "Delete this transcription? This can't be undone.",
      JSON.stringify(plainQuestion)
    );

    // A delete that can't replace the file says so on the card and keeps it.
    const realRename = fs.renameSync;
    fs.renameSync = (from, to, ...rest) => {
      if (String(to).endsWith("history.json")) {
        throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
      }
      return realRename(from, to, ...rest);
    };
    let failedDelete;
    try {
      await deleteRow("recovered words");
      failedDelete = await waitFor(
        () =>
          js(`(() => {
          const li = [...document.querySelectorAll("#history-list li")].find((row) => row.querySelector(".text")?.textContent === "recovered words");
          const status = li?.querySelector(".status.err")?.textContent;
          return status && JSON.stringify({ status, rows: document.querySelectorAll("#history-list li").length, enabled: !li.querySelector("button.delete").disabled });
        })()`),
        "a failed Delete never said so"
      ).then(JSON.parse);
    } finally {
      fs.renameSync = realRename;
    }
    check(
      "a Delete that can't write the file says so and keeps the entry",
      /Couldn't delete this transcription/.test(failedDelete.status) &&
        /\(EBUSY\)/.test(failedDelete.status) &&
        !/history\.json/.test(failedDelete.status) &&
        failedDelete.rows === 3 &&
        failedDelete.enabled &&
        history.list().some((e) => e.text === "recovered words"),
      JSON.stringify(failedDelete)
    );

    // 9 (cont.). Filtered pagination: the pager pages through the matches, and
    // deleting the only match on the last page lands on the page before it.
    for (let i = 1; i <= 7; i++)
      history.add({ raw: `pager item ${i}`, text: `pager item ${i}`, cleaned: false }, historyCfg);
    const pagerView = () =>
      js(`JSON.stringify({
      rows: [...document.querySelectorAll("#history-list li .text")].map((el) => el.textContent),
      range: document.getElementById("history-range").textContent,
      shown: !document.getElementById("history-pager").hidden,
      newer: !document.getElementById("history-newer").disabled,
      older: !document.getElementById("history-older").disabled,
    })`).then(JSON.parse);
    const pagerShows = async (want, message) => {
      let last;
      await waitFor(async () => {
        last = await pagerView();
        return JSON.stringify(last.rows) === JSON.stringify(want);
      }, message);
      return last;
    };
    await searchFor("PAGER item");
    const firstPage = await pagerShows(
      ["pager item 7", "pager item 6", "pager item 5", "pager item 4", "pager item 3"],
      "a search never showed the first page of its matches"
    );
    await js(`document.getElementById("history-older").click(); true`);
    const lastPage = await pagerShows(["pager item 2", "pager item 1"], "Older never showed the rest of the matches");
    check(
      "the pager pages through the matches only, with their count",
      firstPage.shown &&
        firstPage.range === "1–5 of 7 matching" &&
        !firstPage.newer &&
        firstPage.older &&
        lastPage.shown &&
        lastPage.range === "6–7 of 7 matching" &&
        lastPage.newer &&
        !lastPage.older,
      JSON.stringify({ firstPage, lastPage })
    );
    await deleteRow("pager item 2");
    const oneLeft = await pagerShows(["pager item 1"], "a delete on the last page lost the page");
    await deleteRow("pager item 1");
    const backOne = await pagerShows(
      ["pager item 7", "pager item 6", "pager item 5", "pager item 4", "pager item 3"],
      "deleting the last match on a page left the pager stranded"
    );
    check(
      "deleting the last match on a page shows the page before it",
      oneLeft.range === "6–6 of 6 matching" &&
        !backOne.shown &&
        history.list().filter((e) => /^pager item/.test(e.text)).length === 5,
      JSON.stringify({ oneLeft, backOne })
    );
    await searchFor("");

    // 17. Kept recordings (#343). First the honest status, on this machine's
    // real secure storage: without it (headless Linux: no keyring) the switch
    // can't be turned on and says why; with it, it can.
    // Asked as the Settings window: main answers no other sender.
    const realStatus = await invokeHandlers.get("recordings:status")({
      sender: win.webContents,
      senderFrame: win.webContents.mainFrame,
    });
    const card = await waitFor(
      () =>
        js(`(() => {
        const usage = document.getElementById("recordings-usage").textContent;
        return usage && JSON.stringify({
          disabled: document.getElementById("recordings-keep").disabled,
          checked: document.getElementById("recordings-keep").checked,
          reason: document.getElementById("recordings-reason").hidden ? "" : document.getElementById("recordings-reason").textContent,
          usage,
        });
      })()`),
      "the Keep recordings card never showed its status"
    ).then(JSON.parse);
    check(
      "Keep recordings is off by default, and can be turned on only with secure storage",
      !card.checked &&
        card.disabled === !realStatus.secure &&
        (realStatus.secure ? card.reason === "" : /can't be encrypted/.test(card.reason)) &&
        card.usage === "No recordings kept",
      JSON.stringify({ card, secure: realStatus.secure })
    );

    // Then the player, against a store with a stand-in keyring (CI's Linux
    // has none), through the real handlers and History module.
    const recordings = require("../main/recordings");
    const { createAudioStore } = require("../main/audio-store");
    const { encodeWav } = require("../main/util/wav");
    // Async methods only, as Electron 46 has them.
    const keyring = {
      isAsyncEncryptionAvailable: async () => true,
      getSelectedStorageBackend: () => "gnome_libsecret",
      encryptStringAsync: async (text) => Buffer.from(`k:${text}`),
      decryptStringAsync: async (buf) => ({ shouldReEncrypt: false, result: buf.toString().slice(2) }),
    };
    const smokeStore = createAudioStore({
      dir: () => path.join(app.getPath("userData"), "audio"),
      safeStorage: () => keyring,
    });
    const realGetStore = recordings.getStore;
    recordings.getStore = () => smokeStore;
    const { dialog } = require("electron");
    const realSaveDialog = dialog.showSaveDialog;
    const exportPath = path.join(app.getPath("userData"), "exported.wav");
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: exportPath });
    try {
      const keptEntry = history.list().find((e) => e.text === "whole dictation");
      const tone = encodeWav(Float32Array.from({ length: 16000 * 3 }, (_, i) => 0.2 * Math.sin(i / 8)));
      await smokeStore.save(keptEntry.id, tone, { limits: { maxAgeDays: 30, maxMegabytes: 1024 } });
      // Both entries on one page: the pager items above fill the newest one.
      await searchFor("o");
      const rowWith = (text) =>
        `[...document.querySelectorAll("#history-list li")].find((row) => row.querySelector(".text")?.textContent === ${JSON.stringify(text)})`;
      const buttons = await waitFor(
        () =>
          js(`(() => {
          const li = ${rowWith("whole dictation")};
          const other = ${rowWith("recovered words")};
          return li?.querySelector("button.play") && JSON.stringify({
            kept: [...li.querySelectorAll(".actions button")].map((b) => b.textContent),
            other: [...other.querySelectorAll(".actions button")].map((b) => b.textContent),
          });
        })()`),
        "an entry with a kept recording never offered Play"
      ).then(JSON.parse);
      check(
        "an entry with a kept recording offers Play, Export and Retranscribe; one without doesn't",
        ["Play", "Export…", "Retranscribe"].every((b) => buttons.kept.includes(b)) && !buttons.other.includes("Play"),
        JSON.stringify(buttons)
      );

      await js(`(() => {
        window.__revoked = 0;
        const revoke = URL.revokeObjectURL.bind(URL);
        URL.revokeObjectURL = (url) => { window.__revoked += 1; revoke(url); };
        ${rowWith("whole dictation")}.querySelector("button.play").click();
        return true;
      })()`);
      const loaded = await waitFor(
        () =>
          js(`(() => {
          const a = document.querySelector("#history-list audio.player");
          return a && a.readyState >= 1 && Number.isFinite(a.duration) && JSON.stringify({ duration: a.duration, src: a.src.slice(0, 5), controls: a.controls });
        })()`),
        "the kept recording never loaded in the player"
      ).then(JSON.parse);
      const seeked = await js(`new Promise((resolve) => {
        const a = document.querySelector("#history-list audio.player");
        a.pause();
        a.addEventListener("seeked", () => resolve(a.currentTime), { once: true });
        a.currentTime = 2;
        setTimeout(() => resolve(a.currentTime), 3000);
      })`);
      check(
        "Play loads the recording from a blob with seekable controls",
        Math.abs(loaded.duration - 3) < 0.1 && loaded.src === "blob:" && loaded.controls && Math.abs(seeked - 2) < 0.1,
        JSON.stringify({ loaded, seeked })
      );

      await js(`${rowWith("whole dictation")}.querySelector("button.export").click(); true`);
      await waitFor(() => fs.existsSync(exportPath), "Export never wrote the file");
      await sleep(50);
      check("Export saves the original WAV where the user chose", fs.readFileSync(exportPath).equals(tone));

      // Expired while it plays (a tighter limit saved in Settings): the
      // player stops and lets go of its audio, the recording buttons go, and
      // the transcript stays — the same redraw main sends after a prune.
      await js(`document.querySelector("#history-list audio.player").play().catch(() => {}); true`);
      const keptFile = path.join(app.getPath("userData"), "audio", `${keptEntry.id}.wav.enc`);
      const longAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
      fs.utimesSync(keptFile, longAgo, longAgo);
      const expired = smokeStore.prune({ maxAgeDays: 30, maxMegabytes: 1024 });
      win.webContents.send("history:changed", { updated: true });
      const afterExpiry = await waitFor(
        () =>
          js(`(() => {
          const li = ${rowWith("whole dictation")};
          return li && !li.querySelector("button.play") && JSON.stringify({
            players: document.querySelectorAll("audio").length,
            revoked: window.__revoked,
            buttons: [...li.querySelectorAll(".actions button")].map((b) => b.textContent),
          });
        })()`),
        "an expired recording kept its Play button"
      ).then(JSON.parse);
      check(
        "a recording that expires while playing stops the player and releases it; the transcript stays",
        expired.includes(keptEntry.id) &&
          afterExpiry.players === 0 &&
          afterExpiry.revoked === 1 &&
          !afterExpiry.buttons.includes("Export…") &&
          afterExpiry.buttons.includes("Copy") &&
          !fs.existsSync(keptFile),
        JSON.stringify({ expired, afterExpiry })
      );
      // Kept again, and playing, for the delete check below.
      await smokeStore.save(keptEntry.id, tone, { limits: { maxAgeDays: 30, maxMegabytes: 1024 } });
      win.webContents.send("history:changed", { updated: true });
      await waitFor(
        () => js(`!!${rowWith("whole dictation")}?.querySelector("button.play")`),
        "the kept-again recording never offered Play"
      );
      await js(`${rowWith("whole dictation")}.querySelector("button.play").click(); true`);
      await waitFor(
        () => js(`(document.querySelector("#history-list audio.player")?.readyState ?? 0) >= 1`),
        "the kept-again recording never loaded"
      );

      // Deleted while it plays: the player stops and lets go of its audio,
      // and the recording is gone from disk with its entry.
      await js(`(() => {
        const a = document.querySelector("#history-list audio.player");
        a.play().catch(() => {});
        window.confirmDialog = async (m) => ((window.lastConfirm = m), true);
        ${rowWith("whole dictation")}.querySelector("button.delete").click();
        return true;
      })()`);
      const released = await waitFor(
        () =>
          js(`(() => {
          const gone = !${rowWith("whole dictation")};
          return gone && JSON.stringify({
            players: document.querySelectorAll("audio").length,
            revoked: window.__revoked,
            errors: [...document.querySelectorAll("#history-list .status.err")].map((el) => el.textContent).filter(Boolean),
          });
        })()`),
        "deleting the playing entry never removed it"
      ).then(JSON.parse);
      check(
        "deleting the entry being played stops the player, releases its audio, and deletes the recording",
        released.players === 0 &&
          released.revoked === 2 &&
          released.errors.length === 0 &&
          !fs.existsSync(path.join(app.getPath("userData"), "audio", `${keptEntry.id}.wav.enc`)),
        JSON.stringify(released)
      );
      const keptQuestion = await js(`window.lastConfirm`);
      check(
        "deleting an entry with a kept recording says the recording goes too",
        keptQuestion === "Delete this transcription and its kept recording? This can't be undone.",
        JSON.stringify(keptQuestion)
      );

      // Retranscribe, through the real button, on the second page: the
      // result shows under the original — which stays — with its own Copy,
      // and the page stays put. The pipeline is stood in for (it would need
      // an engine): it answers the way pipeline.retranscribe does.
      const olderEntry = history.list().find((e) => e.text === "recovered words");
      await smokeStore.save(olderEntry.id, tone, { limits: { maxAgeDays: 30, maxMegabytes: 1024 } });
      await searchFor("");
      await waitFor(
        () => js(`!document.getElementById("history-older").disabled`),
        "History never offered an older page"
      );
      await js(`document.getElementById("history-older").click(); true`);
      await waitFor(
        () => js(`!!${rowWith("recovered words")}?.querySelector("button.retranscribe")`),
        "the older page never offered Retranscribe"
      );
      const realRetranscribe = invokeHandlers.get("history:retranscribe");
      let finishRetry;
      const retryHeld = new Promise((resolve) => (finishRetry = resolve));
      let answer = "store";
      ipcMain.removeHandler("history:retranscribe");
      registerHandler("history:retranscribe", async (_event, id) => {
        if (answer === "busy") return { ok: false, error: "busy" };
        await retryHeld;
        const retry = {
          seq: Date.now(),
          at: new Date().toISOString(),
          status: "done",
          raw: "retried words",
          text: "Retried words.",
          cleaned: true,
        };
        history.setRetry(id, retry);
        win.webContents.send("history:changed", { updated: true });
        return { ok: true, stored: true, retry };
      });
      try {
        const pageBefore = await js(`document.getElementById("history-range").textContent`);
        await js(`${rowWith("recovered words")}.querySelector("button.retranscribe").click(); true`);
        const running = await waitFor(
          () =>
            js(`(() => {
            const b = ${rowWith("recovered words")}.querySelector("button.retranscribe");
            return b.disabled && b.textContent;
          })()`),
          "Retranscribe never showed it was running"
        );
        finishRetry();
        const shown = await waitFor(
          () =>
            js(`(() => {
            const li = ${rowWith("recovered words")};
            return li?.querySelector(".retry-text") && JSON.stringify({
              original: li.querySelector(".text").textContent,
              retry: li.querySelector(".retry-text").textContent,
              head: li.querySelector(".retry-head").textContent,
              copy: !!li.querySelector("button.retry-copy"),
              range: document.getElementById("history-range").textContent,
            });
          })()`),
          "the retranscription never showed under its entry"
        ).then(JSON.parse);
        check(
          "Retranscribe shows its result under the original, with its own Copy, and keeps the page",
          running === "Retranscribing…" &&
            shown.original === "recovered words" &&
            shown.retry === "Retried words." &&
            /^Retranscribed .* · cleaned$/.test(shown.head) &&
            shown.copy &&
            shown.range === pageBefore &&
            /^6–/.test(pageBefore),
          JSON.stringify({ running, shown, pageBefore })
        );
        answer = "busy";
        await js(`${rowWith("recovered words")}.querySelector("button.retranscribe").click(); true`);
        const refused = await waitFor(
          () =>
            js(`(() => {
            const li = ${rowWith("recovered words")};
            const msg = li.querySelector(".status.err").textContent;
            const b = li.querySelector("button.retranscribe");
            return msg && JSON.stringify({ msg, enabled: !b.disabled, label: b.textContent });
          })()`),
          "a refused retranscription never said why"
        ).then(JSON.parse);
        check(
          "a refused retranscription says why and gives the button back",
          /Another retranscription is still running/.test(refused.msg) &&
            refused.enabled &&
            refused.label === "Retranscribe",
          JSON.stringify(refused)
        );
      } finally {
        finishRetry();
        ipcMain.removeHandler("history:retranscribe");
        registerHandler("history:retranscribe", realRetranscribe);
      }

      // Copy retranscription copies the retranscription, not the original.
      const realCopy = invokeHandlers.get("transcript:copy");
      const copied = [];
      ipcMain.removeHandler("transcript:copy");
      registerHandler("transcript:copy", async (_event, text) => {
        copied.push(text);
        return { ok: true };
      });
      try {
        await js(`${rowWith("recovered words")}.querySelector("button.retry-copy").click(); true`);
        await waitFor(() => copied.length > 0, "Copy retranscription never copied");
      } finally {
        ipcMain.removeHandler("transcript:copy");
        registerHandler("transcript:copy", realCopy);
      }
      check(
        "Copy retranscription copies the retranscribed text, not the original",
        JSON.stringify(copied) === JSON.stringify(["Retried words."]),
        JSON.stringify(copied)
      );

      // A failed and a cancelled retranscription each say what happened, and
      // offer no text to copy.
      const outcome = async (retry, message) => {
        history.setRetry(olderEntry.id, { seq: Date.now() + Math.random(), at: new Date().toISOString(), ...retry });
        win.webContents.send("history:changed", { updated: true });
        return waitFor(
          () =>
            js(`(() => {
            const li = ${rowWith("recovered words")};
            const head = li?.querySelector(".retry-head")?.textContent || "";
            return head.includes(${JSON.stringify(retry.status === "failed" ? "failed" : "cancelled")}) && JSON.stringify({
              head, text: !!li.querySelector(".retry-text"), copy: !!li.querySelector("button.retry-copy"),
              original: li.querySelector(".text").textContent,
            });
          })()`),
          message
        ).then(JSON.parse);
      };
      const failedView = await outcome(
        { status: "failed", error: "service down" },
        "a failed retranscription never said so"
      );
      const cancelledView = await outcome({ status: "cancelled" }, "a cancelled retranscription never said so");
      check(
        "failed and cancelled retranscriptions say what happened, keep the original, and offer nothing to copy",
        /failed: service down$/.test(failedView.head) &&
          /cancelled by a new dictation/.test(cancelledView.head) &&
          !failedView.text &&
          !failedView.copy &&
          !cancelledView.text &&
          !cancelledView.copy &&
          failedView.original === "recovered words" &&
          cancelledView.original === "recovered words",
        JSON.stringify({ failedView, cancelledView })
      );

      // Two Plays in a row, the first one's recording arriving last: only
      // the second plays, and the late one never becomes a stray player.
      const ecoleEntry = history.list().find((e) => e.text === "École ΟΔΟΣ notes");
      await smokeStore.save(ecoleEntry.id, tone, { limits: { maxAgeDays: 30, maxMegabytes: 1024 } });
      win.webContents.send("history:changed", { updated: true });
      await waitFor(
        () => js(`!!${rowWith("École ΟΔΟΣ notes")}?.querySelector("button.play")`),
        "the second kept recording never offered Play"
      );
      const realAudioGet = invokeHandlers.get("history:audio-get");
      let releaseFirst;
      const firstHeld = new Promise((resolve) => (releaseFirst = resolve));
      ipcMain.removeHandler("history:audio-get");
      registerHandler("history:audio-get", async (event, id) => {
        const answer = await realAudioGet(event, id);
        if (id === olderEntry.id) await firstHeld;
        return answer;
      });
      let overlap;
      try {
        await js(`${rowWith("recovered words")}.querySelector("button.play").click(); true`);
        await sleep(100);
        await js(`${rowWith("École ΟΔΟΣ notes")}.querySelector("button.play").click(); true`);
        await waitFor(
          () => js(`!!${rowWith("École ΟΔΟΣ notes")}.querySelector("audio.player")`),
          "the second Play never loaded"
        );
        releaseFirst();
        await sleep(300);
        overlap = await js(`JSON.stringify({
          players: document.querySelectorAll("audio").length,
          inSecond: !!${rowWith("École ΟΔΟΣ notes")}.querySelector("audio.player"),
          inFirst: !!${rowWith("recovered words")}.querySelector("audio.player"),
        })`).then(JSON.parse);
      } finally {
        releaseFirst();
        ipcMain.removeHandler("history:audio-get");
        registerHandler("history:audio-get", realAudioGet);
      }
      check(
        "a Play answered after a newer Play is dropped: one player, in the newer entry",
        overlap.players === 1 && overlap.inSecond && !overlap.inFirst,
        JSON.stringify(overlap)
      );

      // A keyring that won't unwrap the key: the store remembers that for its
      // lifetime (audio-store.js), so unlocking alone doesn't bring the audio
      // back — the guidance says to restart, as docs/retained-audio.md does.
      const lockedStore = createAudioStore({
        dir: () => path.join(app.getPath("userData"), "audio"),
        safeStorage: () => ({
          ...keyring,
          decryptStringAsync: async () => {
            throw new Error("keyring locked");
          },
        }),
      });
      recordings.getStore = () => lockedStore;
      await js(`document.getElementById("history-enabled").dispatchEvent(new Event("change")); true`);
      const lockedLine = await waitFor(
        () =>
          js(`(() => {
          const line = document.getElementById("recordings-status");
          return !line.hidden && /keyring/.test(line.textContent) && line.textContent;
        })()`),
        "a locked keyring never showed its guidance"
      );
      check(
        "a locked keyring's guidance says to unlock it and restart Earheart before deleting",
        /Unlock it, then restart Earheart to play them again; otherwise delete them/.test(lockedLine),
        JSON.stringify(lockedLine)
      );
      recordings.getStore = () => smokeStore;
      await js(`document.getElementById("history-enabled").dispatchEvent(new Event("change")); true`);
      await waitFor(
        () => js(`document.getElementById("recordings-status").hidden`),
        "the guidance stayed after the keyring came back"
      );
    } finally {
      recordings.getStore = realGetStore;
      dialog.showSaveDialog = realSaveDialog;
    }
    await searchFor("");

    // 4. Roving tabindex seated before any interaction.
    const tabStops = JSON.parse(
      await js(`
        JSON.stringify([...document.querySelectorAll(".tab")].map((t) => t.tabIndex));
      `)
    );
    check(
      "exactly one index button is a Tab stop at load",
      tabStops.filter((t) => t === 0).length === 1,
      tabStops.join(",")
    );

    // 2. Arrow keys on the rail switch pages and keep the focus on the rail;
    // the active entry carries aria-current="page".
    const roved = JSON.parse(
      await js(`
        (async () => {
          const { activateTab } = await import("./settings.js");
          activateTab("activity");
          const tab = document.querySelector('.tab[data-tab="activity"]');
          tab.focus();
          tab.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
          const active = document.querySelector(".tab.active");
          return JSON.stringify({
            tab: active ? active.dataset.tab : null,
            current: active ? active.getAttribute("aria-current") : null,
            focus: document.activeElement?.dataset?.tab,
            page: [...document.querySelectorAll(".panel")].filter((p) => !p.hidden).map((p) => p.id).join(","),
          });
        })();
      `)
    );
    check(
      "an arrow key on the rail moves to the next page",
      roved.tab === "system" && roved.page === "tab-system",
      JSON.stringify(roved)
    );
    check("active rail entry carries aria-current", roved.current === "page");
    check("arrow keys keep focus on the rail", roved.focus === "system");

    // 3. Clicking a rail entry opens that page at its top and moves focus to
    // its heading.
    const clicked = JSON.parse(
      await js(`
        (() => {
          document.querySelector("main").scrollTop = 200;
          document.getElementById("tabbtn-dictation").click();
          const active = document.querySelector(".tab.active");
          return JSON.stringify({
            tab: active ? active.dataset.tab : null,
            focus: document.activeElement ? document.activeElement.id : null,
            top: document.querySelector("main").scrollTop,
          });
        })();
      `)
    );
    check("clicking the rail highlights its entry", clicked.tab === "dictation");
    check(
      "clicking the rail moves focus into the page heading",
      clicked.focus === "legend-dictation",
      `activeElement=${clicked.focus}`
    );
    check("clicking the rail opens the page at its top", clicked.top === 0, `scrollTop=${clicked.top}`);

    // Search filters every page in place, counts matches in the rail, and
    // Esc restores the page.
    const search = JSON.parse(
      await js(`(() => {
      const field = document.getElementById("settings-search");
      field.value = "hotkey";
      field.dispatchEvent(new Event("input"));
      const shown = [...document.querySelectorAll(".panel")].filter((p) => !p.hidden).map((p) => p.id);
      const count = document.querySelector('.tab[data-tab="dictation"] .tab-count').textContent;
      const hotkeyRow = !document.getElementById("hotkey").closest(".field").classList.contains("search-miss");
      const micRow = document.getElementById("mic-mode").closest(".field").classList.contains("search-miss") ||
        document.getElementById("tab-sound").hidden;
      const searching = document.body.classList.contains("searching");
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      return JSON.stringify({
        shown, count, hotkeyRow, micRow, searching,
        cleared: field.value === "" && !document.body.classList.contains("searching") &&
          document.querySelectorAll(".search-miss").length === 0 &&
          [...document.querySelectorAll(".panel")].filter((p) => !p.hidden).length === 1,
      });
    })()`)
    );
    check(
      "search filters rows across pages and counts them in the rail",
      search.searching &&
        search.shown.includes("tab-dictation") &&
        Number(search.count) > 0 &&
        search.hotkeyRow &&
        search.micRow,
      JSON.stringify(search)
    );
    check("Esc clears the search and restores the page", search.cleared, JSON.stringify(search));

    // 5. The update card carries the full release notes — the list the
    //    overlay prompt only summarises, and the reason "see Settings" on that
    //    prompt is a promise and not a dead end. Version by version, as text:
    //    the notes are fetched off the network, so they never become markup.
    win.webContents.send("updates:state", {
      status: "available",
      current: "0.24.1",
      latest: "0.26.0",
      progress: null,
      error: null,
      method: "install",
      hint: null,
      notes: [
        { version: "0.26.0", date: "2026-08-10", items: ["Newer thing", "<b>Not markup</b>"] },
        { version: "0.25.0", date: "2026-08-04", items: ["Older thing"] },
      ],
    });
    await sleep(100);
    const notes = JSON.parse(
      await js(`
        (() => {
          const box = document.getElementById("update-notes");
          return JSON.stringify({
            hidden: box.hidden,
            heads: [...box.querySelectorAll(".notes-head")].map((h) => h.textContent),
            items: [...box.querySelectorAll("ul.notes li")].map((li) => li.textContent),
            markup: box.innerHTML.includes("<b>"),
          });
        })()
      `)
    );
    check(
      "the update card lists every version's changes",
      notes.hidden === false &&
        notes.heads.length === 2 &&
        notes.heads[0] === "v0.26.0 — 2026-08-10" &&
        notes.items.length === 3,
      `heads=${JSON.stringify(notes.heads)} items=${JSON.stringify(notes.items)}`
    );
    check("release notes render as text, never markup", notes.markup === false);

    // Up to date again: the list goes with the update it described.
    win.webContents.send("updates:state", {
      status: "idle",
      current: "0.24.1",
      latest: null,
      progress: null,
      error: null,
      method: "install",
      hint: null,
      notes: [],
    });
    await sleep(100);
    const cleared = await js(`document.getElementById("update-notes").hidden`);
    check("the notes clear when the update does", cleared === true, `hidden=${cleared}`);

    await js(`import("./settings.js").then((m) => (m.activateTab("models"), true))`);
    // 6. The engine badge tracks the engine choice. Built-in vs
    //    OpenAI-compatible decides whether audio/words ever leave the machine,
    //    so the pill naming that consequence has to follow the radio in both
    //    directions — and it has to sit in a live region that stays put while
    //    the two states swap, or a screen reader hears the radio label and
    //    nothing about where the data goes.
    for (const kind of ["stt", "cleanup"]) {
      const badge = JSON.parse(
        await js(`
          (() => {
            const read = () => ({
              builtin: !document.getElementById("${kind}-engine-state-builtin").hidden,
              external: !document.getElementById("${kind}-engine-state-external").hidden,
            });
            const pick = (value) => {
              const radio = document.querySelector(
                'input[name="${kind}-engine"][value=' + JSON.stringify(value) + ']'
              );
              radio.checked = true;
              radio.dispatchEvent(new Event("change", { bubbles: true }));
              return read();
            };
            const slot = document
              .getElementById("${kind}-engine-state-builtin")
              .closest("[aria-live]");
            return JSON.stringify({
              external: pick("external"),
              builtin: pick("builtin"),
              live: slot ? slot.getAttribute("aria-live") : null,
            });
          })()
        `)
      );
      check(
        `the ${kind} engine badge follows the engine choice`,
        badge.external.external && !badge.external.builtin && badge.builtin.builtin && !badge.builtin.external,
        `external=${JSON.stringify(badge.external)} builtin=${JSON.stringify(badge.builtin)}`
      );
      check(`the ${kind} engine badge swaps inside a live region`, badge.live === "polite", `aria-live=${badge.live}`);
    }

    // 7. Both custom-model sections offer a way to find a compatible repo
    //    without leaving the flow: an enabled "Browse Hugging Face" pill in
    //    the same action row as "Find versions".
    const browse = JSON.parse(
      await js(`
        JSON.stringify(["stt", "cleanup"].map((kind) => {
          const btn = document.getElementById(kind + "-hf-browse");
          const find = document.getElementById(kind + "-hf-find");
          return {
            kind,
            present: !!btn,
            enabled: !!btn && !btn.disabled,
            label: btn ? btn.textContent.trim() : null,
            sameRow: !!btn && !!find && btn.parentElement === find.parentElement,
          };
        }))
      `)
    );
    for (const b of browse) {
      check(
        `the ${b.kind} section offers a Browse Hugging Face button`,
        b.present && b.enabled && b.label === "Browse Hugging Face" && b.sameRow,
        JSON.stringify(b)
      );
    }

    // 13. An unsupported speech model family is refused where the user pasted
    //     it. The bridge is frozen by contextBridge, so Hugging Face is stubbed
    //     at the Electron transport used by main/util/http-fetch.js.
    const { net } = require("electron");
    const realFetch = net.fetch;
    net.fetch = async (url) => {
      const body = String(url).includes("/tree/")
        ? ["encoder.int8.onnx", "decoder.int8.onnx", "tokens.txt"].map((p) => ({ type: "file", path: p, size: 1 }))
        : { sha: "c".repeat(40) };
      return {
        ok: true,
        status: 200,
        async json() {
          return body;
        },
      };
    };
    let refused;
    try {
      await js(`
        document.getElementById("stt-hf-url").value =
          "csukuangfj/sherpa-onnx-nemo-canary-180m-flash-en-es-de-fr-int8";
        document.getElementById("stt-hf-find").click();
      `);
      refused = JSON.parse(
        await waitFor(
          () =>
            js(`(() => {
              const status = document.getElementById("stt-hf-result");
              if (document.getElementById("stt-hf-find").disabled) return "";
              if (status.className === "status") return "";
              return JSON.stringify({
                text: status.textContent,
                className: status.className,
                pickHidden: document.getElementById("stt-hf-pick").hidden,
              });
            })()`),
          "the Find versions lookup never settled"
        )
      );
    } finally {
      net.fetch = realFetch;
      await js(`document.getElementById("stt-hf-url").value = ""`);
    }
    check(
      "Find versions refuses a Canary repo with a readable error and no version to add",
      /NeMo Canary model, which Earheart can't run/.test(refused.text) &&
        refused.className === "status err" &&
        refused.pickHidden,
      JSON.stringify(refused)
    );

    // 10-11. Drive the real renderer state machine while the IPC download
    // promise is held open, so no model files or network are involved.
    const downloadModels = await js(`JSON.stringify({
      stt: [...document.getElementById("stt-builtin-model").options].map((o) => o.value),
      cleanup: [...document.getElementById("cleanup-builtin-model").options].map((o) => o.value),
    })`).then(JSON.parse);
    const sttDefault = registry.DEFAULT_STT_MODEL;
    const sttModel = downloadModels.stt.find((id) => id !== sttDefault);
    const cleanupModel = downloadModels.cleanup.find((id) => id !== registry.DEFAULT_CLEANUP_MODEL);
    const startModelDownload = async (kind, modelId) =>
      js(`(() => {
      const select = document.getElementById(${JSON.stringify(`${kind}-builtin-model`)});
      select.value = ${JSON.stringify(modelId)};
      select.dispatchEvent(new Event("change", { bubbles: true }));
      const button = document.querySelector("#" + ${JSON.stringify(`${kind}-model-manage`)} + " button");
      button.focus();
      button.click();
      return document.activeElement?.textContent;
    })()`);
    await startModelDownload("stt", sttModel);
    const sttDownload = await waitFor(
      () => downloads.get(`stt:${sttModel}`),
      "Settings download did not reach the engine"
    );
    const sttFocus = await js(`JSON.stringify({
      text: document.activeElement?.textContent,
      label: document.activeElement?.getAttribute("aria-label"),
      rowButton: document.querySelector("#stt-model-manage button")?.textContent,
    })`).then(JSON.parse);
    check(
      "starting a download keeps keyboard focus on its cancel action",
      sttFocus.text === "Cancel" && sttFocus.rowButton === "Cancel",
      JSON.stringify(sttFocus)
    );

    sttDownload.onProgress({
      fraction: 0.42,
      received: 42,
      total: 100,
    });
    const switchedProgress = await js(`(() => {
      const select = document.getElementById("stt-builtin-model");
      select.value = ${JSON.stringify(sttDefault)};
      select.dispatchEvent(new Event("change", { bubbles: true }));
      select.value = ${JSON.stringify(sttModel)};
      select.dispatchEvent(new Event("change", { bubbles: true }));
      return {
        width: document.querySelector("#stt-model-manage .dl-fill")?.style.width,
        status: document.querySelector("#stt-model-manage .status")?.textContent,
        button: document.querySelector("#stt-model-manage button")?.textContent,
      };
    })()`).then((s) => (typeof s === "string" ? JSON.parse(s) : s));
    check(
      "progress from an external download survives switching model selections",
      switchedProgress.width === "42%" &&
        switchedProgress.status.startsWith("42%") &&
        switchedProgress.button === "Cancel",
      JSON.stringify(switchedProgress)
    );

    const wizard = windows.openWizard();
    await waitForLoad(wizard.webContents);
    await checkWindowLock(wizard, {
      role: "wizard",
      refused: { method: "invoke", channel: "history:delete" },
      allowed: { method: "invoke", channel: "models:status" },
      check,
    });
    await wizard.webContents.executeJavaScript(
      `earheart.invoke("models:download", { kind: "cleanup", modelId: ${JSON.stringify(cleanupModel)} }); "started"`,
      true
    );
    const wizardDownload = await waitFor(
      () => downloads.get(`cleanup:${cleanupModel}`),
      "wizard download did not reach the engine"
    );
    const duplicateAction = await startModelDownload("cleanup", cleanupModel);
    await sleep(50);
    const duplicateState = await js(`JSON.stringify({
      button: document.querySelector("#cleanup-model-manage button")?.textContent,
      status: document.querySelector("#cleanup-model-manage .status")?.textContent,
    })`).then(JSON.parse);
    check(
      "Settings keeps a wizard-owned download active after Already downloading",
      duplicateAction === "Cancel" && duplicateState.button === "Cancel" && duplicateState.status === "Downloading…",
      JSON.stringify({ duplicateAction, ...duplicateState })
    );
    wizardDownload.onProgress({
      fraction: 0.73,
      received: 73,
      total: 100,
    });
    downloads.get(`stt:${sttModel}`).onProgress({
      fraction: 0.58,
      received: 58,
      total: 100,
    });
    const wizardProgress = await js(`(() => {
      const select = document.getElementById("cleanup-builtin-model");
      select.value = ${JSON.stringify(cleanupModel)};
      select.dispatchEvent(new Event("change", { bubbles: true }));
      return {
        width: document.querySelector("#cleanup-model-manage .dl-fill")?.style.width,
        status: document.querySelector("#cleanup-model-manage .status")?.textContent,
      };
    })()`).then((s) => (typeof s === "string" ? JSON.parse(s) : s));
    check(
      "wizard-started progress survives Settings model changes",
      wizardProgress.width === "73%" && wizardProgress.status.startsWith("73%"),
      JSON.stringify(wizardProgress)
    );
    const concurrentProgress = await js(`JSON.stringify({
      stt: document.querySelector("#stt-model-manage .status")?.textContent,
      cleanup: document.querySelector("#cleanup-model-manage .status")?.textContent,
      sttWidth: document.querySelector("#stt-model-manage .dl-fill")?.style.width,
      cleanupWidth: document.querySelector("#cleanup-model-manage .dl-fill")?.style.width,
    })`).then(JSON.parse);
    check(
      "concurrent model progress remains isolated by kind and model",
      concurrentProgress.stt.startsWith("58%") &&
        concurrentProgress.cleanup.startsWith("73%") &&
        concurrentProgress.sttWidth === "58%" &&
        concurrentProgress.cleanupWidth === "73%",
      JSON.stringify(concurrentProgress)
    );

    sttDownload.resolve();
    wizardDownload.resolve();
    await sleep(250);
    windows.closeWizard();
    const completionAnnouncement = await js(`JSON.stringify({
      text: document.getElementById("model-dl-announce").textContent,
      live: document.getElementById("model-dl-announce").getAttribute("aria-live"),
    })`).then(JSON.parse);
    check(
      "successful downloads announce completion in the persistent live region",
      completionAnnouncement.live === "polite" && /Downloaded/.test(completionAnnouncement.text),
      JSON.stringify(completionAnnouncement)
    );

    const failedModel = downloadModels.stt.find((id) => id !== sttDefault && id !== sttModel);
    await startModelDownload("stt", failedModel);
    const failedDownload = await waitFor(
      () => downloads.get(`stt:${failedModel}`),
      "failed download did not reach the engine"
    );
    // Choosing the model also saves it a moment later. That save must not
    // start a download that just failed or was cancelled again.
    const choiceSaved = () =>
      waitFor(
        () => js(`document.getElementById("save-status").textContent.includes("switches in once it's downloaded")`),
        "the chosen model was never saved as waiting for its download",
        500
      );
    failedDownload.reject(downloadError("DOWNLOAD_UNREACHABLE", "Download failed for model.onnx: offline"));
    await choiceSaved();
    const failedState = await js(`JSON.stringify({
      button: document.querySelector("#stt-model-manage button")?.textContent,
      status: document.querySelector("#stt-model-manage .status")?.textContent,
      announcement: document.getElementById("model-dl-announce").textContent,
    })`).then(JSON.parse);
    // The raw transfer error is for the log; the row shows its code's
    // translated text (error-text.js).
    const failedText = require("../main/i18n").t("error.downloadUnreachable");
    check(
      "failed downloads retain an error and retry action",
      downloadCalls.filter((call) => call === `stt:${failedModel}`).length === 1 &&
        failedState.button === "Retry download" &&
        failedState.status === failedText &&
        failedState.announcement.endsWith(failedText),
      JSON.stringify(failedState)
    );
    const cancelModel = downloadModels.stt.find((id) => id !== sttDefault && id !== sttModel && id !== failedModel);
    await startModelDownload("stt", cancelModel);
    const cancelButton = await waitFor(
      () => js(`document.querySelector("#stt-model-manage button")?.textContent === "Cancel"`),
      "cancel action did not render"
    );
    if (cancelButton !== true) throw new Error("cancel action was not available");
    await js(`document.getElementById("save-status").textContent = "";
      document.querySelector("#stt-model-manage button").click()`);
    await choiceSaved();
    const cancelledState = await js(`JSON.stringify({
      button: document.querySelector("#stt-model-manage button")?.textContent,
      status: document.querySelector("#stt-model-manage .status")?.textContent,
      announcement: document.getElementById("model-dl-announce").textContent,
    })`).then(JSON.parse);
    check(
      "cancelling a download restores its retryable state and announcement",
      downloadCalls.filter((call) => call === `stt:${cancelModel}`).length === 1 &&
        cancelledState.button === "Download" &&
        // The save redrew the row, which only names a failure.
        cancelledState.status === "Not downloaded" &&
        cancelledState.announcement.endsWith("Cancelled"),
      JSON.stringify(cancelledState)
    );

    engines.remove = async () => {
      // A refusal written for the user (engines/index.js), so the row shows its text.
      throw inUseError();
    };
    await js(`window.confirmDialog = async () => true; true`);
    await js(`(() => {
      const select = document.getElementById("stt-builtin-model");
      select.value = ${JSON.stringify(sttModel)};
      select.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    await waitFor(
      () => js(`document.querySelector("#stt-model-manage button")?.textContent === "Remove"`),
      "installed model did not expose Remove"
    );
    await js(`document.querySelector("#stt-model-manage button").click()`);
    const removalFailure = await waitFor(
      () => js(`document.querySelector("#stt-model-manage .status")?.textContent === ${JSON.stringify(IN_USE_TEXT)}`),
      "failed model removal did not appear in the row"
    );
    const removalAnnouncement = await js(`JSON.stringify({
      text: document.getElementById("model-dl-announce").textContent,
      live: document.getElementById("model-dl-announce").getAttribute("aria-live"),
    })`).then(JSON.parse);
    check(
      "failed model removals appear in the persistent live region",
      removalFailure === true &&
        removalAnnouncement.live === "polite" &&
        removalAnnouncement.text.endsWith(IN_USE_TEXT),
      JSON.stringify(removalAnnouncement)
    );

    // Removing a model through the real confirmation leaves its dropdown
    // working. Electron's native confirm() left a window unable to open a
    // <select> popup afterwards (reported on Windows, reproduced on Linux), so
    // this runs the real in-page dialog with real input events on every CI OS
    // and asks Chromium whether the popup opened (:open). With the native
    // confirm in its place, the same click leaves :open false.
    {
      const busyRemove = engines.remove;
      const cleanupModel = registry.DEFAULT_CLEANUP_MODEL;
      installedModels.add(`cleanup:${cleanupModel}`);
      engines.remove = async (kind, modelId) => {
        installedModels.delete(`${kind}:${modelId}`);
      };
      // The cleanup model row only shows with cleanup on and the built-in
      // engine picked; put the form back afterwards.
      const formBefore = await js(`JSON.stringify({
        enabled: document.getElementById("cleanup-enabled").checked,
        engine: document.querySelector('input[name="cleanup-engine"]:checked').value,
      })`).then(JSON.parse);
      const setCleanupForm = ({ enabled, engine }) =>
        js(`(() => {
        const box = document.getElementById("cleanup-enabled");
        if (box.checked !== ${enabled}) box.click();
        const radio = document.querySelector('input[name="cleanup-engine"][value=${JSON.stringify(engine)}]');
        radio.checked = true;
        radio.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      })()`);
      await setCleanupForm({ enabled: true, engine: "builtin" });
      await js(`window.confirmDialog = window.realConfirmDialog; true`);
      await selectModel("cleanup", cleanupModel);
      // As after a finished download: the window re-reads models:status.
      win.webContents.send("models:done", { kind: "cleanup", modelId: cleanupModel, ok: true });
      await js(`document.getElementById("cleanup-builtin-model").scrollIntoView({ block: "center" }); true`);
      await sleep(300);
      // A real mouse click at an element's centre, through Chromium's input
      // pipeline rather than a synthetic DOM click.
      // Waits until the target has held still for two frames first: closing
      // the confirmation hands focus back and the panel can still be settling,
      // and a click aimed at where the element was a moment ago misses it.
      const realClick = async (selector) => {
        const rect = await js(`new Promise((resolve) => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return resolve(null);
          let last = "", still = 0, frames = 0;
          const tick = () => {
            const r = el.getBoundingClientRect();
            const now = [r.x, r.y, r.width, r.height].map(Math.round).join(",");
            still = now === last ? still + 1 : 0;
            last = now;
            if (still >= 2 || ++frames > 120) return resolve([r.x + r.width / 2, r.y + r.height / 2]);
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        })`);
        if (!rect) return false;
        const [x, y] = rect.map(Math.round);
        win.webContents.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
        win.webContents.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
        return true;
      };
      const removeShown = await waitFor(
        () => js(`document.querySelector("#cleanup-model-manage button")?.textContent === "Remove"`),
        "installed cleanup model did not expose Remove"
      );
      await realClick("#cleanup-model-manage button");
      const dialogOpen = await waitFor(
        () => js(`document.querySelector("dialog.confirm-dialog")?.open === true`),
        "Remove did not open the confirmation"
      );
      await realClick("dialog.confirm-dialog .row button:last-child");
      const removed = await waitFor(
        () =>
          js(`!document.querySelector("dialog.confirm-dialog") &&
          document.querySelector("#cleanup-model-manage .status")?.textContent === "Not downloaded"`),
        "confirming did not remove the model"
      );
      // The bug this guards (#409) is persistent: once it bites, the dropdown
      // stays shut until the window is refocused, so every click fails. Under
      // headless X a first click right after the dialog closes is sometimes
      // dropped on its own (seen on main too), so one more click 300ms later
      // tells that flake from the bug.
      const isOpen = () => js(`document.getElementById("cleanup-builtin-model").matches(":open")`);
      let opened = false;
      for (let attempt = 0; attempt < 2 && !opened; attempt++) {
        if (attempt) await sleep(300);
        await realClick("#cleanup-builtin-model");
        opened = await waitFor(isOpen, "the model dropdown did not open after the removal").catch(() => false);
      }
      win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
      win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
      await sleep(200);
      check(
        "after removing a model through the real confirmation, a real click opens its dropdown",
        removeShown === true && dialogOpen === true && removed === true && opened === true,
        JSON.stringify({ platform: process.platform, removeShown, dialogOpen, removed, opened })
      );
      await js(`window.confirmDialog = async () => true; true`);
      await setCleanupForm(formBefore);
      engines.remove = busyRemove;
    }

    await js(`(() => {
      const select = document.getElementById("cleanup-builtin-model");
      select.value = ${JSON.stringify(registry.DEFAULT_CLEANUP_MODEL)};
      select.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);

    // 13. Settings saved by main while the window is open reach the form.
    const unsaved = "An edit the user has not saved yet";
    await js(`document.getElementById("cleanup-prompt").value = ${JSON.stringify(unsaved)}; true`);
    const before = settings.get();
    settings.save({
      ...before,
      output: { ...before.output, mode: "clipboard" },
      updates: { ...before.updates, remind: false },
    });
    const reflected = await waitFor(
      () =>
        js(`(async () => {
          const { collect } = await import("./settings.js");
          const { baseline } = await import("./settings/state.js");
          const mode = document.querySelector('input[name="output-mode"]:checked')?.value;
          const remind = document.getElementById("updates-remind").checked;
          return mode === "clipboard" && !remind
            ? JSON.stringify({
                mode,
                remind,
                prompt: document.getElementById("cleanup-prompt").value,
                status: document.getElementById("save-status").textContent,
                // What the next Save would send (collect() + baseline).
                sends: { mode: collect().output.mode, remind: collect().updates.remind, baseline },
              })
            : "";
        })()`),
      "the open form did not show the main-side change"
    ).then(JSON.parse);
    check(
      "a main-side save shows in the open form and keeps unsaved edits",
      reflected.mode === "clipboard" && reflected.remind === false && reflected.prompt === unsaved,
      JSON.stringify(reflected)
    );
    check(
      "the form says why its controls changed",
      /Output mode changed from the Earheart icon's menu/.test(reflected.status) &&
        /Update reminders turned off/.test(reflected.status),
      JSON.stringify(reflected.status)
    );
    check(
      "the form's next save carries the main-side change and its baseline",
      reflected.sends.mode === "clipboard" &&
        reflected.sends.remind === false &&
        reflected.sends.baseline.outputMode === "clipboard" &&
        reflected.sends.baseline.remind === false,
      JSON.stringify(reflected.sends)
    );

    // 8. A fresh profile preselects the default cleanup model in both windows.
    const cleanupDefault = registry.getModel("cleanup", registry.DEFAULT_CLEANUP_MODEL);
    const readCleanupPick = (wc) =>
      wc
        .executeJavaScript(
          `JSON.stringify({
          value: document.getElementById("cleanup-builtin-model").value,
          first: document.getElementById("cleanup-builtin-model").options[0]?.value,
        })`,
          true
        )
        .then(JSON.parse);
    const settingsPick = await readCleanupPick(win.webContents);
    // The premise of the preselect checks: were the default the first catalog
    // entry, a lost `select.value = …` would pass them silently.
    check(
      "the default cleanup model is not the first option (check 8's premise)",
      settingsPick.first !== cleanupDefault.id,
      JSON.stringify(settingsPick)
    );
    check(
      "Settings preselects the default cleanup model on a fresh profile",
      settingsPick.value === cleanupDefault.id,
      JSON.stringify(settingsPick)
    );
    const wizardForDefaults = windows.openWizard();
    await waitForLoad(wizardForDefaults.webContents);
    await sleep(1200);
    const wizardPick = await readCleanupPick(wizardForDefaults.webContents);
    const wizardNote = await wizardForDefaults.webContents.executeJavaScript(
      `document.getElementById("cleanup-builtin-note").textContent`,
      true
    );
    // 14. A main-side save while the wizard is open reaches its output step.
    const beforeWizard = settings.get();
    settings.save({ ...beforeWizard, output: { ...beforeWizard.output, mode: "paste-copy" } });
    const wizardReflected = await waitFor(
      () =>
        wizardForDefaults.webContents.executeJavaScript(
          `(async () => {
            const { collect, baseline } = await import("./wizard.js");
            const mode = document.querySelector('input[name="output-mode"]:checked')?.value;
            return mode === "paste-copy"
              ? JSON.stringify({
                  mode,
                  sends: collect().output.mode,
                  baseline,
                  announced: document.getElementById("sync-announce").textContent,
                })
              : "";
          })()`,
          true
        ),
      "the open wizard did not show the main-side change"
    ).then(JSON.parse);
    windows.closeWizard();
    check(
      "a main-side save shows in the open wizard and moves its baseline",
      wizardReflected.mode === "paste-copy" &&
        wizardReflected.sends === "paste-copy" &&
        wizardReflected.baseline.outputMode === "paste-copy" &&
        /Output mode changed/.test(wizardReflected.announced),
      JSON.stringify(wizardReflected)
    );
    check(
      "the wizard preselects the default cleanup model on a fresh profile",
      wizardPick.value === cleanupDefault.id,
      JSON.stringify(wizardPick)
    );
    check(
      "the default cleanup model is not the wizard's first option (check 8's premise)",
      wizardPick.first !== cleanupDefault.id,
      JSON.stringify(wizardPick)
    );
    check(
      "the wizard shows the default cleanup model's note",
      wizardNote === cleanupDefault.note,
      JSON.stringify(wizardNote)
    );

    // Save downloads a selected built-in model that is missing before it
    // persists (check 16). The Saves from here on test other fields, so the
    // models they select — the form's, and the defaults a custom-model removal
    // falls back to — count as downloaded.
    const selectedModels = JSON.parse(
      await js(`JSON.stringify([
      "stt:" + document.getElementById("stt-builtin-model").value,
      "cleanup:" + document.getElementById("cleanup-builtin-model").value,
    ])`)
    );
    for (const key of [
      ...selectedModels,
      `stt:${registry.DEFAULT_STT_MODEL}`,
      `cleanup:${registry.DEFAULT_CLEANUP_MODEL}`,
    ]) {
      installedModels.add(key);
    }

    // 13. The Performance limits clamp on the real Save: out-of-range entries
    // reach disk as the field's own min/max, not as typed (#210), and Save
    // says so. Last, since it saves the whole form.
    await js(`(() => {
      document.getElementById("max-seconds").value = "-5";
      document.getElementById("idle-unload").value = "9999";
      import("./settings.js").then((m) => { document.getElementById("save-status").className = "status save-line"; m.applyAgain(); return true; });
    })()`);
    const savedLimits = await waitFor(() => {
      const saved = settings.get();
      // Wait for the clamped values themselves, so stale state can't satisfy it.
      return saved.audio.maxRecordingSeconds === 10 && saved.engines.idleUnloadMinutes === 240 && saved;
    }, "Save did not store the clamped limits (10 s, 240 min)");
    check(
      "Save clamps max dictation length and idle unload to their ranges",
      savedLimits.audio.maxRecordingSeconds === 10 && savedLimits.engines.idleUnloadMinutes === 240,
      `max=${savedLimits.audio.maxRecordingSeconds} idle=${savedLimits.engines.idleUnloadMinutes}`
    );
    const shownLimits = await waitFor(
      () =>
        js(`(() => {
        const status = document.getElementById("save-status").textContent;
        return status.startsWith("Saved —") && JSON.stringify({
          status,
          max: document.getElementById("max-seconds").value,
          idle: document.getElementById("idle-unload").value,
        });
      })()`),
      "Save never reported the adjusted limits"
    ).then(JSON.parse);
    check(
      "Save keeps the window open and shows the limits it stored",
      !win.isDestroyed() &&
        shownLimits.max === "10" &&
        shownLimits.idle === "240" &&
        shownLimits.status.includes("Max dictation length set to 10 s") &&
        shownLimits.status.includes("Idle unload set to 240 min"),
      JSON.stringify(shownLimits)
    );

    // "Deliver as one line" (#68): the switch is what Save sends — read
    // through the page's own collect(), so the window stays open for the
    // checks after this one.
    const singleLineSent = JSON.parse(
      await js(`(async () => {
      const { collect } = await import("./settings.js");
      const box = document.getElementById("output-single-line");
      const before = box.checked;
      box.checked = !before;
      const sent = collect().output.singleLine;
      box.checked = before;
      return JSON.stringify({ before, sent });
    })()`)
    );
    check(
      "Deliver as one line is sent from its switch",
      singleLineSent.sent === !singleLineSent.before,
      JSON.stringify(singleLineSent)
    );

    // 13. Custom-model removal. Saved settings select a custom model of each
    // kind, so the reload below starts the renderer from them, as a user who
    // picked those models would.
    const customStt = {
      id: "custom-acme-smoke-stt-int8",
      kind: "stt",
      label: "smoke-stt · int8",
      note: "smoke fixture",
      engine: "sherpa-parakeet",
      custom: true,
      files: [{ name: "model.int8.onnx", url: "https://example.invalid/model.int8.onnx" }],
      sherpa: { family: "transducer" },
    };
    const customCleanup = {
      id: "custom-acme-smoke-q4-k-m",
      kind: "cleanup",
      label: "smoke · Q4_K_M",
      note: "smoke fixture",
      engine: "llama-gguf",
      custom: true,
      files: [{ name: "smoke-Q4_K_M.gguf", url: "https://example.invalid/smoke-Q4_K_M.gguf" }],
      gguf: { file: "smoke-Q4_K_M.gguf" },
    };
    const customListed = {
      ...customCleanup,
      id: "custom-acme-listed-q8-0",
      label: "listed · Q8_0",
      files: [{ name: "listed-Q8_0.gguf", url: "https://example.invalid/listed-Q8_0.gguf" }],
      gguf: { file: "listed-Q8_0.gguf" },
    };
    installedModels.add(`stt:${customStt.id}`);
    installedModels.add(`cleanup:${customCleanup.id}`);
    const seeded = settings.get();
    settings.save({
      ...seeded,
      stt: { ...seeded.stt, engine: "builtin", builtin: { ...seeded.stt.builtin, model: customStt.id } },
      cleanup: {
        ...seeded.cleanup,
        engine: "builtin",
        builtin: { ...seeded.cleanup.builtin, model: customCleanup.id },
      },
      customModels: [customStt, customCleanup, customListed],
    });
    // The save registers them (engines/catalog.js, bound above).
    win.webContents.reload();
    await waitForLoad(win.webContents);
    await sleep(1200);
    await js(`import("./settings.js").then((m) => (m.activateTab("models"), true))`);

    // A failed delete of the installed, selected custom STT model. The delete
    // is held open first, to see the row while the removal is in flight.
    let releaseRemoval;
    const removalHeld = new Promise((resolve) => (releaseRemoval = resolve));
    engines.remove = async () => {
      await removalHeld;
      throw inUseError();
    };
    await js(`window.confirms = []; window.confirmDialog = async (m) => (window.confirms.push(m), true); true`);
    if (!(await clickRowButton("stt", "Remove"))) throw new Error("custom STT row has no Remove");
    await waitFor(
      () => rowState("stt").then((r) => r.status === "Removing…"),
      "an in-flight removal did not show Removing…"
    );
    const inFlight = await js(`JSON.stringify({
      status: document.querySelector("#stt-model-manage .status")?.textContent,
      disabled: [...document.querySelectorAll("#stt-model-manage button")].map((b) => b.disabled),
    })`).then(JSON.parse);
    check(
      "an in-flight model removal shows Removing… and disables the row's buttons",
      inFlight.status === "Removing…" && inFlight.disabled.length > 0 && inFlight.disabled.every(Boolean),
      JSON.stringify(inFlight)
    );
    releaseRemoval();
    await waitFor(
      () => rowState("stt").then((r) => r.status === IN_USE_TEXT),
      "failed custom removal did not appear in the STT row"
    );
    const sttFailure = await rowState("stt");
    sttFailure.enabled = await js(
      `[...document.querySelectorAll("#stt-model-manage button")].every((b) => !b.disabled)`
    );
    // A failed delete through "Remove from list" on an uninstalled custom model.
    await selectModel("cleanup", customListed.id);
    if (!(await clickRowButton("cleanup", "Remove from list"))) {
      throw new Error("uninstalled custom row has no Remove from list");
    }
    await waitFor(
      () => rowState("cleanup").then((r) => r.status === IN_USE_TEXT),
      "failed Remove from list did not appear in the cleanup row"
    );
    const listedFailure = await rowState("cleanup");
    const confirms = await js(`JSON.stringify(window.confirms)`).then(JSON.parse);
    check(
      "removing an installed custom model warns that its download is deleted; an uninstalled one doesn't",
      confirms.length === 2 &&
        confirms[0].includes("downloaded files") &&
        confirms[0].includes(customStt.label) &&
        confirms[1] === `Remove ${customListed.label} from your models?`,
      JSON.stringify(confirms)
    );
    check(
      "failed custom model removals show the error and keep the entry",
      sttFailure.select === customStt.id &&
        sttFailure.enabled === true &&
        sttFailure.announcement.endsWith(IN_USE_TEXT) &&
        listedFailure.select === customListed.id &&
        listedFailure.announcement.endsWith(IN_USE_TEXT) &&
        [customStt.id, customCleanup.id, customListed.id].every((id) => definitionIds().includes(id)) &&
        settings.get().stt.builtin.model === customStt.id,
      JSON.stringify({ sttFailure, listedFailure, definitions: definitionIds() })
    );

    // M5 (epic #427): a removal whose call itself fails (the handler throws
    // past wrap(), or the IPC guard refuses it) must not leave the row on
    // "Removing…" with its buttons disabled. A rejected call's own text
    // (Electron's "Error invoking remote method …" around the handler's raw
    // error) never reaches the page: each says so in the generic words.
    {
      const GENERIC = "Something went wrong. Open the error log from Settings for details.";
      const RAW = /Error invoking remote method|fell over/;
      const realRemove = invokeHandlers.get("models:remove-custom");
      ipcMain.removeHandler("models:remove-custom");
      registerHandler("models:remove-custom", () => {
        throw new Error("bridge fell over");
      });
      try {
        await clickRowButton("stt", "Remove");
        const rejected = await waitFor(
          () =>
            js(`(() => {
            const status = document.querySelector("#stt-model-manage .status")?.textContent || "";
            const buttons = [...document.querySelectorAll("#stt-model-manage button")];
            return status.includes(${JSON.stringify(GENERIC)}) && JSON.stringify({ status, enabled: buttons.every((b) => !b.disabled) });
          })()`),
          "a rejected removal left the row stuck"
        )
          .then(JSON.parse)
          .catch(async (err) => ({
            error: err.message,
            status: await js(`document.querySelector("#stt-model-manage .status")?.textContent`),
          }));
        check(
          "a removal whose call rejects restores the row and says it failed, without the raw rejection",
          rejected.enabled === true && !RAW.test(rejected.status),
          JSON.stringify(rejected)
        );
      } finally {
        ipcMain.removeHandler("models:remove-custom");
        registerHandler("models:remove-custom", realRemove);
      }
      // The same for a connection test: never "Testing…" for good.
      const realTest = invokeHandlers.get("stt:test");
      ipcMain.removeHandler("stt:test");
      registerHandler("stt:test", () => {
        throw new Error("test bridge fell over");
      });
      try {
        await js(`document.getElementById("stt-test").click(); true`);
        const tested = await waitFor(
          () =>
            js(`(() => {
            const el = document.getElementById("stt-test-result");
            return el.textContent.includes(${JSON.stringify(GENERIC)}) && JSON.stringify({
              text: el.textContent, className: el.className, enabled: !document.getElementById("stt-test").disabled,
            });
          })()`),
          "a rejected connection test stayed on Testing…"
        )
          .then(JSON.parse)
          .catch(async (err) => ({
            error: err.message,
            text: await js(`document.getElementById("stt-test-result").textContent`),
          }));
        check(
          "a connection test whose call rejects says it failed, without the raw rejection, and re-enables the button",
          tested.className === "status err" && tested.enabled === true && !RAW.test(tested.text),
          JSON.stringify(tested)
        );
      } finally {
        ipcMain.removeHandler("stt:test");
        registerHandler("stt:test", realTest);
      }
      // M5 (cont.): Clear history, Commands… and the auto-paste Fix each say
      // when their call itself fails, and leave their button usable.
      const failing = async (channel, run) => {
        const real = invokeHandlers.get(channel);
        ipcMain.removeHandler(channel);
        registerHandler(channel, () => {
          throw new Error(`${channel} fell over`);
        });
        try {
          return await run();
        } finally {
          ipcMain.removeHandler(channel);
          // palette:open is installed later, by palette-smoke.
          if (real) registerHandler(channel, real);
        }
      };
      const shown = (selector) =>
        js(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        return !el.hidden && el.textContent.includes(${JSON.stringify(GENERIC)}) && JSON.stringify({ text: el.textContent, className: el.className });
      })()`);
      const cleared = await failing("history:clear", async () => {
        await js(`window.confirmDialog = async () => true; document.getElementById("history-clear").click(); true`);
        return waitFor(() => shown("#history-clear-status"), "a rejected Clear history said nothing")
          .then(JSON.parse)
          .catch((err) => ({ error: err.message }));
      });
      check(
        "a Clear history whose call rejects says it failed, without the raw rejection",
        !cleared.error && !RAW.test(cleared.text),
        JSON.stringify(cleared)
      );
      const opened = await failing("palette:open", async () => {
        await js(`document.getElementById("commands").click(); true`);
        return waitFor(() => shown("#commands-status"), "a rejected Commands… said nothing")
          .then(JSON.parse)
          .catch((err) => ({ error: err.message }));
      });
      check(
        "a Commands… whose call rejects says it failed, without the raw rejection",
        !opened.error && !RAW.test(opened.text),
        JSON.stringify(opened)
      );
      const fixed = await failing("permissions:accessibility-fix", async () => {
        await js(`document.getElementById("accessibility-fix").click(); true`);
        return waitFor(
          () =>
            js(`(() => {
            const text = document.getElementById("accessibility-status").textContent;
            return text.includes(${JSON.stringify(GENERIC)}) && JSON.stringify({
              text, className: document.getElementById("accessibility-status").className,
              enabled: !document.getElementById("accessibility-fix").disabled,
            });
          })()`),
          "a rejected auto-paste Fix said nothing"
        )
          .then(JSON.parse)
          .catch((err) => ({ error: err.message }));
      });
      check(
        "an auto-paste Fix whose call rejects says it failed, without the raw rejection, and re-enables the button",
        fixed.className === "status err" && fixed.enabled === true && !RAW.test(fixed.text),
        JSON.stringify(fixed)
      );
      // The error log and a History search, each rejected. (A rejected save
      // is checked with the refused one, in a window of its own.)
      const logFailed = await failing("logs:open", async () => {
        await js(`document.getElementById("open-logs").click(); true`);
        return waitFor(() => shown("#open-logs-result"), "a rejected Open log said nothing")
          .then(JSON.parse)
          .catch((err) => ({ error: err.message }));
      });
      check(
        "an Open log whose call rejects says it failed, without the raw rejection",
        !logFailed.error && !RAW.test(logFailed.text),
        JSON.stringify(logFailed)
      );
      const searchFailed = await failing("history:search", async () => {
        await js(`(() => {
          const field = document.getElementById("history-search");
          field.value = "rejected search";
          field.dispatchEvent(new Event("input", { bubbles: true }));
          return true;
        })()`);
        return waitFor(
          () => js(`document.getElementById("tab-activity").textContent.includes(${JSON.stringify(GENERIC)})`),
          "a rejected History search said nothing"
        ).catch((err) => ({ error: err.message }));
      });
      await js(`(() => {
        const field = document.getElementById("history-search");
        field.value = "";
        field.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      })()`);
      check(
        "a History search whose call rejects says it failed in the generic words",
        searchFailed === true,
        JSON.stringify(searchFailed)
      );
      // Nothing anywhere on the page carries a raw rejection: its text, the
      // values of its fields, or a title or label.
      const leaked = await js(`(() => {
        const texts = [document.body.textContent];
        for (const el of document.querySelectorAll("input, textarea")) texts.push(el.value);
        for (const el of document.querySelectorAll("[title], [aria-label]")) {
          texts.push(el.getAttribute("title") || "", el.getAttribute("aria-label") || "");
        }
        return texts.filter((text) => ${RAW}.test(text)).map((text) => text.slice(0, 200));
      })()`);
      check("no rejected call's raw text reaches the Settings page", leaked.length === 0, JSON.stringify(leaked));
    }

    // The retry succeeds once the files can be deleted.
    const removed = [];
    engines.remove = async (kind, modelId) => {
      removed.push(`${kind}:${modelId}`);
    };
    await clickRowButton("cleanup", "Remove from list");
    await waitFor(
      () =>
        js(
          `![...document.getElementById("cleanup-builtin-model").options].some((o) => o.value === ${JSON.stringify(customListed.id)})`
        ),
      "Remove from list retry did not drop the entry"
    );
    // Removing the selected custom models: each select must land on the
    // default, not on "" (a select set to a missing option reads back empty).
    await selectModel("cleanup", customCleanup.id);
    await clickRowButton("cleanup", "Remove");
    await clickRowButton("stt", "Remove");
    await waitFor(
      () =>
        js(`![...document.querySelectorAll("#stt-builtin-model option, #cleanup-builtin-model option")]
        .some((o) => o.value === ${JSON.stringify(customStt.id)} || o.value === ${JSON.stringify(customCleanup.id)})`),
      "custom models were not removed from the selects"
    );
    const afterRemove = { stt: await rowState("stt"), cleanup: await rowState("cleanup") };
    check(
      "removing the selected custom models leaves each select on the default",
      afterRemove.stt.select === registry.DEFAULT_STT_MODEL &&
        afterRemove.cleanup.select === registry.DEFAULT_CLEANUP_MODEL &&
        // The last removal (STT) is announced in the persistent live region.
        afterRemove.stt.announcement === `${customStt.label}: Removed` &&
        removed.length === 3,
      JSON.stringify({ afterRemove, removed })
    );

    // Save goes through the real settings:save handler, so count saves to
    // know when the renderer's own one has landed.
    let rendererSaves = 0;
    const saveSettings = settings.save;
    settings.save = (next) => {
      rendererSaves++;
      return saveSettings(next);
    };
    await js(
      `import("./settings.js").then((m) => { document.getElementById("save-status").className = "status save-line"; m.applyAgain(); return true; }); true`
    );
    await waitFor(() => rendererSaves > 0, "Save after removing custom models did not reach main");
    settings.save = saveSettings;
    const persisted = {
      stt: settings.get().stt.builtin.model,
      cleanup: settings.get().cleanup.builtin.model,
      customModels: definitionIds(),
    };
    check(
      "Save after removing the selected custom models persists the defaults, never an empty id",
      persisted.stt === registry.DEFAULT_STT_MODEL &&
        persisted.cleanup === registry.DEFAULT_CLEANUP_MODEL &&
        persisted.customModels.length === 0,
      JSON.stringify(persisted)
    );

    // API key fields through live apply: a saved key shows as set, a typed
    // one is applied and leaves the field, Remove clears it.
    const liveSave = async (label, action) => {
      const before = rendererSaves;
      settings.save = (next) => {
        rendererSaves++;
        return saveSettings(next);
      };
      try {
        await js(action);
        await waitFor(() => rendererSaves > before, `${label} did not reach main`);
        await waitFor(() => js(`import("./settings.js").then((m) => !m.saveInFlight())`), `${label} did not finish`);
      } finally {
        settings.save = saveSettings;
      }
    };
    const keyUi = () =>
      js(`JSON.stringify({
      value: document.getElementById("stt-key").value,
      placeholder: document.getElementById("stt-key").placeholder,
      removeShown: !document.getElementById("stt-key-saved").hidden,
      status: document.getElementById("save-status").textContent,
    })`).then(JSON.parse);
    const withSavedKey = { ...settings.get(), stt: { ...settings.get().stt, apiKey: "sk-smoke-saved" } };
    await settings.sealKeys(withSavedKey);
    settings.save(withSavedKey);
    await js(`(async () => {
      const { resetKeyFields } = await import("./settings.js");
      const { setKeys, setKeyStorage } = await import("./settings/state.js");
      const d = await earheart.invoke("settings:get");
      setKeys(d.keys);
      setKeyStorage(d.keyStorage);
      resetKeyFields();
      return true;
    })()`);
    const shownSaved = await keyUi();
    check(
      "a saved key shows as set, with an empty field and a Remove button",
      shownSaved.value === "" && shownSaved.placeholder !== "" && shownSaved.removeShown,
      JSON.stringify(shownSaved)
    );
    await liveSave(
      "applying a typed key",
      `(() => {
      const field = document.getElementById("stt-key");
      field.value = "sk-smoke-typed";
      field.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`
    );
    const afterTyped = await keyUi();
    check(
      "a typed key is applied to main and the field empties",
      settings.get().stt.apiKey === "sk-smoke-typed" && afterTyped.value === "" && afterTyped.removeShown,
      JSON.stringify(afterTyped)
    );
    await liveSave("applying Remove", `document.getElementById("stt-key-remove").click(); true`);
    const afterRemoveSave = await keyUi();
    check(
      "choosing Remove is applied and clears the stored key",
      settings.get().stt.apiKey === "" && !afterRemoveSave.removeShown && afterRemoveSave.placeholder === "",
      JSON.stringify(afterRemoveSave)
    );

    // 14. A microphone chosen while permission or enumeration is pending
    // survives completion and is what Save writes to disk. Each case reopens
    // Settings on a saved device, holds the real loadMicrophones() at one
    // await, makes the choice through the real <select>, then releases.
    // Runs last: each case opens its own window, and the cases rewrite the
    // profile's microphone.
    discardAndCloseSettings();
    await waitFor(() => win.isDestroyed(), "settings window did not close");
    const SAVED_MIC = "saved-usb-mic";
    const ALT_MIC = "desk-mic";
    const raceDevices = [
      { kind: "audioinput", deviceId: "default", label: "Default - Saved USB Mic" },
      { kind: "audioinput", deviceId: SAVED_MIC, label: "Saved USB Mic" },
      { kind: "audioinput", deviceId: ALT_MIC, label: "Desk Mic" },
      { kind: "videoinput", deviceId: "camera", label: "Camera" },
    ];
    async function micRace({ hold, choose, reject = false, save = false, seedAlt = false, auto = false }) {
      // Each race starts in manual mode: automatic selection hides the picker
      // it focuses, and an earlier race may have saved "auto".
      settings.save({ ...settings.get(), audio: { ...settings.get().audio, deviceId: SAVED_MIC, micMode: "manual" } });
      const raceWin = windows.openSettings();
      await waitForLoad(raceWin.webContents);
      await sleep(1200);
      const run = (code) => raceWin.webContents.executeJavaScript(code, true);
      try {
        // Keep the saved option the form restored, and hold the media
        // promises when the real control first receives focus.
        const seeded = await run(`(async () => {
          const page = await import("./settings.js");
          page.activateTab("sound");
          const select = document.getElementById("mic-device");
          if (${seedAlt}) {
            const alt = document.createElement("option");
            alt.value = ${JSON.stringify(ALT_MIC)};
            alt.textContent = "Microphone 1";
            select.appendChild(alt);
          }
          const probe = (window.__micProbe = { calls: [], stopped: 0, done: false, error: null });
          const held = (stage) => new Promise((resolve, reject) => { probe[stage] = { resolve, reject }; });
          const stream = { getTracks: () => [{ stop: () => { probe.stopped++; } }] };
          const devices = ${JSON.stringify(raceDevices)};
          navigator.mediaDevices.getUserMedia = () => {
            probe.calls.push("getUserMedia");
            return ${JSON.stringify(hold)} === "permission" ? held("permission").then(() => stream) : Promise.resolve(stream);
          };
          navigator.mediaDevices.enumerateDevices = () => {
            probe.calls.push("enumerateDevices");
            return ${JSON.stringify(hold)} === "enumerate" ? held("enumerate").then(() => devices) : Promise.resolve(devices);
          };
          select.focus();
          // The first focus started the discovery; settle the probe with it.
          page.micDiscovery.then(
            () => { probe.done = true; },
            (err) => { probe.error = String(err); probe.done = true; }
          );
          return select.value;
        })()`);
        const heldCall = hold === "permission" ? "getUserMedia" : "enumerateDevices";
        await waitFor(
          () => run(`window.__micProbe.calls.includes(${JSON.stringify(heldCall)})`),
          `loader did not reach ${heldCall}`
        );
        if (choose !== undefined) {
          await run(`(() => {
            const select = document.getElementById("mic-device");
            select.value = ${JSON.stringify(choose)};
            select.dispatchEvent(new Event("change", { bubbles: true }));
          })()`);
        }
        if (auto) {
          // Automatic selection chosen while the enumeration is pending (#339).
          await run(`(() => {
            const mode = document.getElementById("mic-mode");
            mode.value = "auto";
            mode.dispatchEvent(new Event("change", { bubbles: true }));
            const bt = document.getElementById("mic-bluetooth");
            bt.checked = false;
            bt.dispatchEvent(new Event("change", { bubbles: true }));
          })()`);
        }
        if (hold === "permission") {
          await run(
            reject
              ? `window.__micProbe.permission.reject(new DOMException("denied", "NotAllowedError"))`
              : `window.__micProbe.permission.resolve()`
          );
        } else if (hold === "enumerate") {
          await run(`window.__micProbe.enumerate.resolve()`);
        }
        await waitFor(() => run(`window.__micProbe.done`), "loader did not settle");
        const state = JSON.parse(
          await run(`(() => {
          const select = document.getElementById("mic-device");
          const label = (id) => select.querySelector('option[value="' + CSS.escape(id) + '"]')?.textContent ?? null;
          const result = JSON.stringify({
            seeded: ${JSON.stringify(seeded)},
            value: select.value,
            saved: label(${JSON.stringify(SAVED_MIC)}),
            alt: label(${JSON.stringify(ALT_MIC)}),
            values: [...select.options].map((o) => o.value),
            status: document.getElementById("mic-device-status").textContent,
            stopped: window.__micProbe.stopped,
            error: window.__micProbe.error,
            mode: document.getElementById("mic-mode").value,
            bluetooth: document.getElementById("mic-bluetooth").checked,
            optionsHidden: document.getElementById("mic-auto-options").hidden,
            pickerHidden: document.getElementById("mic-device-field").hidden,
            inUse: document.getElementById("mic-in-use-name").textContent,
          });
          delete navigator.mediaDevices.getUserMedia;
          delete navigator.mediaDevices.enumerateDevices;
          return result;
        })()`)
        );
        if (save) {
          await run(
            `import("./settings.js").then((m) => { document.getElementById("save-status").className = "status save-line"; m.applyAgain(); return true; })`
          );
          await savedThenClose(raceWin, "Save never reported Saved");
          const savedAudio = JSON.parse(fs.readFileSync(path.join(userData, "settings.json"), "utf8")).audio;
          state.persisted = savedAudio.deviceId;
          state.persistedAudio = savedAudio;
        }
        return state;
      } finally {
        if (!raceWin.isDestroyed()) {
          discardAndCloseSettings();
          await waitFor(() => raceWin.isDestroyed(), "settings window did not close");
        }
      }
    }
    const refreshed = (s) =>
      s.saved === "Saved USB Mic" &&
      s.alt === "Desk Mic" &&
      !s.values.includes("default") &&
      !s.values.includes("camera") &&
      new Set(s.values).size === s.values.length;

    const heldEnumeration = await micRace({ hold: "enumerate", choose: "", save: true });
    check(
      "System default chosen while enumeration is pending survives completion",
      heldEnumeration.seeded === SAVED_MIC && heldEnumeration.value === "" && !heldEnumeration.error,
      JSON.stringify(heldEnumeration)
    );
    check(
      "enumeration still refreshes microphone options and labels after a pending choice",
      refreshed(heldEnumeration) && heldEnumeration.stopped === 1,
      JSON.stringify(heldEnumeration)
    );
    check(
      "Save persists System default chosen during enumeration",
      heldEnumeration.persisted === "",
      JSON.stringify(heldEnumeration.persisted)
    );
    const heldPermission = await micRace({ hold: "permission", choose: "" });
    check(
      "System default chosen while microphone permission is pending survives completion",
      heldPermission.value === "" && refreshed(heldPermission) && !heldPermission.error,
      JSON.stringify(heldPermission)
    );
    const altChoice = await micRace({ hold: "enumerate", choose: ALT_MIC, seedAlt: true, save: true });
    check(
      "another microphone chosen during enumeration survives, relabelled, and is saved",
      altChoice.value === ALT_MIC && refreshed(altChoice) && altChoice.persisted === ALT_MIC,
      JSON.stringify(altChoice)
    );
    const untouched = await micRace({ hold: "none" });
    check(
      "an untouched saved microphone stays selected with its refreshed label",
      untouched.value === SAVED_MIC && refreshed(untouched) && untouched.status === "",
      JSON.stringify(untouched)
    );
    const autoDuring = await micRace({ hold: "enumerate", auto: true, save: true });
    check(
      "automatic selection chosen while enumeration is pending survives it and Save writes it, keeping the saved device",
      autoDuring.mode === "auto" &&
        autoDuring.bluetooth === false &&
        autoDuring.optionsHidden === false &&
        autoDuring.pickerHidden === true &&
        autoDuring.inUse !== "" &&
        autoDuring.persistedAudio?.micMode === "auto" &&
        autoDuring.persistedAudio?.micIncludeBluetooth === false &&
        autoDuring.persisted === SAVED_MIC,
      JSON.stringify(autoDuring)
    );
    const manualRaces = [heldEnumeration, heldPermission, altChoice, untouched];
    check(
      "manual mode shows the microphone picker and names the chosen microphone as in use",
      manualRaces.every((r) => r.pickerHidden === false) &&
        heldEnumeration.inUse === "System default" &&
        heldPermission.inUse === "System default" &&
        altChoice.inUse === "Desk Mic" &&
        untouched.inUse === "Saved USB Mic",
      JSON.stringify(manualRaces.map((r) => [r.pickerHidden, r.inUse]))
    );
    const denied = await micRace({ hold: "permission", choose: "", reject: true });
    check(
      "a choice made before microphone permission is denied is kept",
      denied.value === "" && denied.stopped === 0 && !denied.error,
      JSON.stringify(denied)
    );

    // The overlay's devices reach the "Microphone in use" preview when Settings
    // regains focus, without Settings opening a microphone. With Bluetooth off
    // the Bluetooth OS default is skipped.
    {
      const audioBefore = settings.get().audio;
      settings.save({
        ...settings.get(),
        audio: { ...audioBefore, deviceId: "", micMode: "auto", micIncludeBluetooth: false },
      });
      smokeSeenDevices = [];
      const seenWin = windows.openSettings();
      await waitForLoad(seenWin.webContents);
      await sleep(1200);
      const run = (code) => seenWin.webContents.executeJavaScript(code, true);
      try {
        await run(`import("./settings.js").then((m) => (m.activateTab("sound"), true))`);
        const before = await run(`document.getElementById("mic-in-use-name").textContent`);
        smokeMicRecords = [
          { name: "Pixel Buds Pro 2", bluetooth: true, virtual: false },
          { name: "Desk Mic", bluetooth: false, virtual: false },
        ];
        smokeSeenDevices = [
          { deviceId: "default", label: "Default - Pixel Buds Pro 2", groupId: "g-buds" },
          { deviceId: "buds", label: "Pixel Buds Pro 2", groupId: "g-buds" },
          { deviceId: "builtin", label: "Desk Mic", groupId: "g-desk" },
        ];
        // As on a real machine before Settings opens a microphone: its own
        // enumeration has no labels (the smoke's fake devices always do).
        await run(`(() => {
          navigator.mediaDevices.enumerateDevices = async () => [
            { kind: "audioinput", deviceId: "default", label: "", groupId: "" },
            { kind: "audioinput", deviceId: "builtin", label: "", groupId: "" },
          ];
          window.dispatchEvent(new Event("focus"));
          return true;
        })()`);
        let after = "";
        await waitFor(async () => {
          after = await run(`document.getElementById("mic-in-use-name").textContent`);
          return after === "Desk Mic";
        }, "the in-use row did not pick up the overlay's devices on focus");
        check(
          "Settings previews the automatic choice from the overlay's devices once it regains focus",
          before === "Decided when you start dictating" && after === "Desk Mic",
          JSON.stringify({ before, after })
        );
      } finally {
        await run(`delete navigator.mediaDevices.enumerateDevices; true`).catch(() => {});
        smokeSeenDevices = [];
        smokeMicRecords = [];
        if (!seenWin.isDestroyed()) {
          discardAndCloseSettings();
          await waitFor(() => seenWin.isDestroyed(), "settings window did not close");
        }
        settings.save({ ...settings.get(), audio: audioBefore });
      }
    }

    // 16. Save downloads a selected built-in model that isn't installed, and
    // persists only after it is. Each case opens a fresh window (and closes it
    // with Close once Save says "Saved") and holds the fake engine's transfer
    // open.
    const savedJson = () => JSON.parse(fs.readFileSync(path.join(userData, "settings.json"), "utf8"));
    const notInstalled = (kind) =>
      registry
        .listModels(kind)
        .map((m) => m.id)
        .find((id) => !installedModels.has(`${kind}:${id}`) && !isInstalled(kind, id));
    const saveSttModel = notInstalled("stt");
    const saveCleanupModel = notInstalled("cleanup");
    // The wizard checks after this block read the saved models; put back the
    // ones saved before it.
    const modelsBeforeSaves = { stt: settings.get().stt.builtin, cleanup: settings.get().cleanup.builtin };
    let saveCount = 0;
    const countedSave = settings.save;
    settings.save = (next) => {
      saveCount++;
      return countedSave(next);
    };
    async function openSaveWindow() {
      const saveWin = windows.openSettings();
      await waitForLoad(saveWin.webContents);
      await sleep(1200);
      const run = (code) => saveWin.webContents.executeJavaScript(code, true);
      const select = (kind, modelId) =>
        run(`(() => {
        const select = document.getElementById(${JSON.stringify(`${kind}-builtin-model`)});
        select.value = ${JSON.stringify(modelId)};
        select.dispatchEvent(new Event("change", { bubbles: true }));
      })()`);
      const state = (kind) =>
        run(`import("./settings.js").then((m) => JSON.stringify({
        save: document.getElementById("save-status").textContent,
        saveClass: document.getElementById("save-status").className,
        saveDisabled: m.saveInFlight(),
        row: document.querySelector(${JSON.stringify(`#${kind}-model-manage .status`)})?.textContent,
        width: document.querySelector(${JSON.stringify(`#${kind}-model-manage .dl-fill`)})?.style.width,
        buttons: [...document.querySelectorAll(${JSON.stringify(`#${kind}-model-manage button`)})].map((b) => b.textContent),
      }))`).then(JSON.parse);
      return { saveWin, run, select, state };
    }
    try {
      // Choosing a model that isn't downloaded applies everything else at
      // once, keeps the current model, downloads the chosen one with the
      // row's progress, and switches when it lands. Repeated saves start no
      // second transfer.
      {
        const { saveWin, run, select, state } = await openSaveWindow();
        const callsBefore = downloadCalls.length;
        const savesBefore = saveCount;
        const previous = savedJson().stt.builtin.model;
        await run(`import("./settings.js").then((m) => (m.activateTab("models"), true))`);
        await select("stt", saveSttModel);
        await waitFor(() => downloadCalls.length > callsBefore, "choosing a missing model did not start its download");
        downloads.get(`stt:${saveSttModel}`).onProgress({ fraction: 0.42, received: 42, total: 100 });
        await run(`import("./settings.js").then((m) => (m.applyAgain(), true)); true`);
        const during = await waitFor(
          () => state("stt").then((s) => s.width === "42%" && !s.saveDisabled && s),
          "the switch download never showed progress"
        );
        check(
          "choosing a missing model downloads it without a Download click, keeping the current one meanwhile",
          downloadCalls.slice(callsBefore).join() === `stt:${saveSttModel}` &&
            saveCount > savesBefore &&
            savedJson().stt.builtin.model === previous,
          JSON.stringify({
            calls: downloadCalls.slice(callsBefore),
            saves: saveCount - savesBefore,
            model: savedJson().stt.builtin.model,
          })
        );
        check(
          "the switch download shows its progress and says it switches when done",
          during.row.startsWith("42%") &&
            during.buttons.includes("Cancel") &&
            /^Downloading .+ switches when it's done\.$/.test(during.save),
          JSON.stringify(during)
        );
        downloads.get(`stt:${saveSttModel}`).resolve();
        await savedThenClose(saveWin, "the model never switched after its download");
        check(
          "the chosen model is saved once it is downloaded, with one transfer",
          savedJson().stt.builtin.model === saveSttModel && downloadCalls.slice(callsBefore).length === 1,
          JSON.stringify({ calls: downloadCalls.slice(callsBefore), model: savedJson().stt.builtin.model })
        );
      }

      // Failure, cancel, then a Download already running when the model is chosen.
      {
        const { saveWin, run, select, state } = await openSaveWindow();
        await run(`import("./settings.js").then((m) => (m.activateTab("models"), true))`);
        const savedCleanup = savedJson().cleanup.builtin.model;
        await select("cleanup", saveCleanupModel);
        // The raw transfer error is for the log; the form shows its code's
        // translated text (error-text.js).
        const checksumError = require("../main/i18n").t("error.downloadChecksum");
        let callsBefore = downloadCalls.length - 1;
        await waitFor(
          () => downloadCalls.slice(callsBefore).includes(`cleanup:${saveCleanupModel}`),
          "choosing the cleanup model did not start its download"
        );
        downloads
          .get(`cleanup:${saveCleanupModel}`)
          .reject(downloadError("DOWNLOAD_CHECKSUM", "Checksum mismatch for model.gguf"));
        const failed = await waitFor(
          () => state("cleanup").then((s) => s.save.includes(checksumError) && !s.buttons.includes("Cancel") && s),
          "a failed switch download never said so"
        );
        check(
          "a failed switch download shows the translated error and keeps the previous model",
          failed.save.includes(checksumError) &&
            /Still using the previous model/.test(failed.save) &&
            failed.saveClass.includes("err") &&
            !failed.saveDisabled &&
            !saveWin.isDestroyed() &&
            savedJson().cleanup.builtin.model === savedCleanup &&
            failed.row === checksumError &&
            failed.buttons.includes("Retry download"),
          JSON.stringify(failed)
        );

        // An unrelated save keeps holding the failed model back without
        // starting its download again; the row's Retry does.
        callsBefore = downloadCalls.length;
        await run(`import("./settings.js").then((m) => (m.applyAgain(), true)); true`);
        await sleep(300);
        check(
          "an unrelated save does not restart a failed switch download",
          downloadCalls.length === callsBefore && savedJson().cleanup.builtin.model === savedCleanup,
          JSON.stringify(downloadCalls.slice(callsBefore))
        );
        await run(
          `[...document.querySelectorAll("#cleanup-model-manage button")].find((b) => b.textContent === "Retry download").click(); true`
        );
        await waitFor(() => downloadCalls.length > callsBefore, "Retry download did not restart the download");
        await waitFor(
          () => state("cleanup").then((s) => s.buttons.includes("Cancel")),
          "the retried download did not offer Cancel"
        );
        await run(
          `[...document.querySelectorAll("#cleanup-model-manage button")].find((b) => b.textContent === "Cancel").click(); true`
        );
        const cancelled = await waitFor(
          () => state("cleanup").then((s) => s.row === "Cancelled" && !s.buttons.includes("Cancel") && s),
          "a cancelled retry never said so"
        );
        check(
          "cancelling a retried download says so and keeps the previous model",
          savedJson().cleanup.builtin.model === savedCleanup,
          JSON.stringify(cancelled)
        );

        callsBefore = downloadCalls.length;
        await run(
          `[...document.querySelectorAll("#cleanup-model-manage button")].find((b) => b.textContent === "Download").click(); true`
        );
        await waitFor(() => downloadCalls.length > callsBefore, "Download did not start");
        await run(`import("./settings.js").then((m) => (m.applyAgain(), true)); true`);
        await sleep(150);
        const joined = {
          calls: downloadCalls.slice(callsBefore),
          open: !saveWin.isDestroyed(),
          model: savedJson().cleanup.builtin.model,
        };
        downloads.get(`cleanup:${saveCleanupModel}`).resolve();
        await savedThenClose(saveWin, "the model never switched after the running download finished");
        check(
          "a save during a running Download joins it instead of starting another",
          joined.calls.length === 1 &&
            joined.open &&
            joined.model === savedCleanup &&
            downloadCalls.slice(callsBefore).length === 1 &&
            savedJson().cleanup.builtin.model === saveCleanupModel,
          JSON.stringify(joined)
        );
      }

      // Two missing models: both download, each switches when its own lands,
      // and a failed one keeps its predecessor while the other switches.
      {
        const missingModels = (kind) =>
          registry
            .listModels(kind)
            .map((m) => m.id)
            .filter((id) => !installedModels.has(`${kind}:${id}`) && !isInstalled(kind, id));
        const [sttTwo] = missingModels("stt");
        const [cleanupFirst] = missingModels("cleanup");
        const { saveWin, run, select, state } = await openSaveWindow();
        await run(`import("./settings.js").then((m) => (m.activateTab("models"), true))`);
        const before = savedJson();
        const callsBefore = downloadCalls.length;
        await select("stt", sttTwo);
        await select("cleanup", cleanupFirst);
        await waitFor(
          () =>
            downloadCalls.slice(callsBefore).includes(`stt:${sttTwo}`) &&
            downloadCalls.slice(callsBefore).includes(`cleanup:${cleanupFirst}`),
          "choosing two missing models did not download both"
        );
        downloads
          .get(`cleanup:${cleanupFirst}`)
          .reject(downloadError("DOWNLOAD_UNREACHABLE", "Download failed for model.gguf: offline"));
        const unreachable = require("../main/i18n").t("error.downloadUnreachable");
        await waitFor(
          () => state("cleanup").then((s) => s.save.includes(unreachable)),
          "the failed cleanup download never said so"
        );
        downloads.get(`stt:${sttTwo}`).resolve();
        await waitFor(() => savedJson().stt.builtin.model === sttTwo, "speech never switched after its download");
        check(
          "each missing model switches on its own download, and a failed one keeps its predecessor",
          savedJson().stt.builtin.model === sttTwo &&
            savedJson().cleanup.builtin.model === before.cleanup.builtin.model &&
            downloadCalls.slice(callsBefore).filter((c) => c === `stt:${sttTwo}`).length === 1,
          JSON.stringify({
            calls: downloadCalls.slice(callsBefore),
            stt: savedJson().stt.builtin.model,
            cleanup: savedJson().cleanup.builtin.model,
          })
        );
        await clickClose(saveWin);
      }

      // Installed selection: a change applies on its own, downloads nothing,
      // keeps the window open and says "Saved" (#298); an interaction that
      // changes nothing saves nothing; a captured hotkey applies too; closing
      // the window doesn't lose a change still waiting on its pause.
      {
        const { saveWin, run, state } = await openSaveWindow();
        const callsBefore = downloadCalls.length;
        const savesBefore = saveCount;
        await run(`(() => {
          const field = document.getElementById("max-seconds");
          window.__maxStep = Number(field.value) < Number(field.max) ? 1 : -1;
          field.value = String(Number(field.value) + window.__maxStep);
          field.dispatchEvent(new Event("change", { bubbles: true }));
        })()`);
        const saved = await waitFor(
          () => state("stt").then((s) => s.saveClass.includes("ok") && s),
          "a live change with installed models never reported Saved"
        );
        await sleep(300);
        check(
          "a live change with downloaded models downloads nothing and saves once",
          downloadCalls.length === callsBefore && saveCount === savesBefore + 1,
          JSON.stringify({ calls: downloadCalls.slice(callsBefore), saves: saveCount - savesBefore })
        );
        check(
          "a live change keeps Settings open and says Saved, with no button",
          !saveWin.isDestroyed() && saved.save === "Saved" && !saved.saveDisabled,
          JSON.stringify(saved)
        );
        await run(`(() => {
          document.querySelector(".tab").click();
          document.body.dispatchEvent(new KeyboardEvent("keyup", { key: "Shift", bubbles: true }));
        })()`);
        await sleep(500);
        check(
          "a click or key that edits nothing saves nothing",
          saveCount === savesBefore + 1,
          JSON.stringify({ saves: saveCount - savesBefore })
        );
        await run(`(() => {
          const field = document.getElementById("pause-hotkey");
          field.click();
          field.dispatchEvent(new KeyboardEvent("keydown", {
            key: "F9", code: "F9", ctrlKey: true, altKey: true, shiftKey: true, bubbles: true, cancelable: true,
          }));
          field.blur();
        })()`);
        const captured = await waitFor(
          () => /F9$/.test(savedJson().pauseHotkey || "") && run(`document.getElementById("pause-hotkey").value`),
          "a captured hotkey was not applied"
        );
        check(
          "capturing a hotkey applies it without a Save",
          /\+Shift\+F9$/.test(captured) && !/CommandOrControl/.test(captured),
          JSON.stringify(captured)
        );
        // A typed edit waits on its pause; closing first still sends it.
        await run(`(() => {
          const field = document.getElementById("max-seconds");
          field.value = String(Number(field.value) - window.__maxStep);
          field.dispatchEvent(new Event("input", { bubbles: true }));
        })()`);
        const typed = Number(await run(`document.getElementById("max-seconds").value`));
        await sleep(50);
        await clickClose(saveWin);
        await waitFor(
          () => savedJson().audio.maxRecordingSeconds === typed,
          "closing lost a typed change waiting on its pause",
          300
        );
        check(
          "closing the window sends a typed change still waiting on its pause",
          savedJson().audio.maxRecordingSeconds === typed,
          JSON.stringify({ typed, saved: savedJson().audio.maxRecordingSeconds })
        );
        const after = settings.get();
        settings.save({ ...after, pauseHotkey: "" });
      }

      // Hold the first settings:save's answer and answer saves in arrival
      // order, so a check can act while a save is in flight. Each save is
      // handled when it arrives, as main does: the IPC guard refuses a sender
      // already destroyed (main/ipc-guard.js), so a save sent as the window
      // closes must be handled before the window goes, not after the hold.
      // Returns release() and a restore().
      const holdFirstSave = () => {
        const realSave = invokeHandlers.get("settings:save");
        let release;
        const held = new Promise((resolve) => (release = resolve));
        let calls = 0;
        let chain = Promise.resolve();
        ipcMain.removeHandler("settings:save");
        registerHandler("settings:save", (event, request) => {
          const first = ++calls === 1;
          const reply = realSave(event, request);
          const answer = chain.then(async () => {
            if (first) await held;
            return reply;
          });
          chain = answer.catch(() => {});
          return answer;
        });
        return {
          release,
          calls: () => calls,
          restore: () => {
            ipcMain.removeHandler("settings:save");
            registerHandler("settings:save", realSave);
          },
        };
      };

      // A quit or update install with a change still pending (epic #427 M2,
      // under live apply): requestSettingsClose holds it, the page sends the
      // change, then the window closes and the held quit goes on. Nothing is
      // asked, and a Settings with nothing pending holds nothing.
      //
      // No wall-clock race with the typing pause: main is asked only once
      // the page has said a change is pending (settings:dirty, observed), and
      // every settings:save answer is held until the check releases it, so
      // the change is still pending when the quit asks whether or not the
      // pause has fired by then.
      {
        const { saveWin, run } = await openSaveWindow();
        check(
          "a quit with nothing pending in Settings is not held",
          windows.requestSettingsClose({ onClosed: () => {} }) === true && !saveWin.isDestroyed()
        );
        const hold = holdFirstSave();
        let dirtyReported = false;
        const onDirty = (event, dirty) => {
          if (event.sender === saveWin.webContents && dirty === true) dirtyReported = true;
        };
        ipcMain.on("settings:dirty", onDirty);
        try {
          await run(`(() => {
            const field = document.getElementById("max-seconds");
            field.value = String(Number(field.value) === 600 ? 590 : 600);
            field.dispatchEvent(new Event("input", { bubbles: true }));
          })()`);
          const typed = Number(await run(`document.getElementById("max-seconds").value`));
          await waitFor(() => Promise.resolve(dirtyReported), "Settings never reported its change pending", 1000);
          let closedAfter = null;
          const held = windows.requestSettingsClose({
            onClosed: () => {
              closedAfter = savedJson().audio.maxRecordingSeconds;
            },
          });
          // The quit's flush reaches main (or the pause's save already has);
          // its answer is held, so Settings must still be open.
          await waitFor(() => Promise.resolve(hold.calls() >= 1), "the held quit never sent the change");
          const heldOpen = !saveWin.isDestroyed() && closedAfter === null;
          hold.release();
          await waitFor(() => saveWin.isDestroyed(), "a held quit never closed Settings", 1000);
          await waitFor(() => closedAfter !== null, "the held quit never went on");
          check(
            "a quit with a change pending is held until Settings sends it, then closes it",
            held === false && heldOpen && closedAfter === typed && savedJson().audio.maxRecordingSeconds === typed,
            JSON.stringify({ held, heldOpen, typed, closedAfter })
          );
        } finally {
          ipcMain.removeListener("settings:dirty", onDirty);
          hold.release();
          hold.restore();
        }
      }

      // A refused save (main answers { ok: false, error }: nothing written)
      // keeps the sent values in the form and says it couldn't save. It is
      // not retried on its own, but a later change sends the refused value
      // with the new one, and the header's Retry sends it again as it is.
      {
        const { saveWin, run } = await openSaveWindow();
        const realSave = invokeHandlers.get("settings:save");
        const requests = [];
        let refuse = 1;
        let reject = 0;
        ipcMain.removeHandler("settings:save");
        registerHandler("settings:save", (event, request) => {
          requests.push(request);
          if (reject > 0) {
            reject--;
            throw new Error("settings:save fell over at /home/someone/.config/earheart/settings.json");
          }
          if (refuse > 0) {
            refuse--;
            return { ok: false, error: "Couldn't write the settings file (smoke)" };
          }
          return realSave(event, request);
        });
        const header = () =>
          run(`JSON.stringify({
            text: document.getElementById("save-status").textContent,
            err: document.getElementById("save-status").classList.contains("err"),
            retry: !document.getElementById("save-retry").hidden,
            maxSeconds: Number(document.getElementById("max-seconds").value),
            idle: Number(document.getElementById("idle-unload").value),
          })`).then(JSON.parse);
        const change = (id) =>
          run(`(() => {
            const field = document.getElementById(${JSON.stringify(id)});
            const value = Number(field.value);
            field.value = String(value === Number(field.max) ? value - 1 : value + 1);
            field.dispatchEvent(new Event("change", { bubbles: true }));
            return Number(field.value);
          })()`);
        try {
          const savedBefore = savedJson().audio.maxRecordingSeconds;
          const refusedValue = await change("max-seconds");
          const refused = await waitFor(
            () => header().then((h) => h.err && h),
            "a refused save never said it couldn't save"
          );
          check(
            "a refused save keeps the sent value in the form, says it couldn't save, and offers Retry",
            refused.text === "Could not save: Couldn't write the settings file (smoke)" &&
              refused.retry &&
              refused.maxSeconds === refusedValue &&
              requests.length === 1 &&
              savedJson().audio.maxRecordingSeconds === savedBefore,
            JSON.stringify({ refused, requests: requests.length })
          );
          // A shared field saved elsewhere meanwhile (the correction window
          // adding a word, twice in a row): each note joins the refusal
          // instead of replacing it, Retry stays, and the line is the refusal
          // alone again once the notes pass. The broadcasts don't count the
          // refused value as saved.
          {
            const bare = "Could not save: Couldn't write the settings file (smoke)";
            const note = "Dictionary updated with saved spellings.";
            const addWord = (word) => {
              const disk = settings.get();
              settings.save({
                ...disk,
                cleanup: { ...disk.cleanup, dictionary: [...(disk.cleanup.dictionary || []), word] },
              });
            };
            const clean = () => run(`import("./settings.js").then((m) => m.cleanSettings?.audio?.maxRecordingSeconds)`);
            const inForm = (word) =>
              run(`document.getElementById("cleanup-dictionary").value.includes(${JSON.stringify(word)})`);
            addWord("refusalsmokeword");
            const noted = await waitFor(
              () => Promise.all([inForm("refusalsmokeword"), header()]).then(([merged, h]) => merged && h),
              "a shared field saved elsewhere after a refusal never reached the form"
            );
            const cleanAfterFirst = await clean();
            addWord("refusalsmoketwo");
            const second = await waitFor(
              () => Promise.all([inForm("refusalsmoketwo"), header()]).then(([merged, h]) => merged && h),
              "a second word saved elsewhere after a refusal never reached the form"
            );
            // The note lasts four seconds: poll well past that.
            const later = await waitFor(
              () => header().then((h) => h.text === bare && h),
              "the refusal never came back alone after the notes passed",
              1500
            );
            const cleanMax = await clean();
            check(
              "changes saved elsewhere after a refusal keep the refusal and its Retry, and the refused value unsaved",
              noted.err &&
                noted.retry &&
                noted.text === `${bare} ${note}` &&
                second.err &&
                second.retry &&
                second.text === `${bare} ${note}` &&
                later.err &&
                later.retry &&
                later.maxSeconds === refusedValue &&
                cleanAfterFirst !== refusedValue &&
                cleanMax !== refusedValue &&
                requests.length === 1 &&
                savedJson().audio.maxRecordingSeconds === savedBefore,
              JSON.stringify({ noted, second, later, cleanAfterFirst, cleanMax, requests: requests.length })
            );
          }
          // A later change: the next request carries the refused value too.
          const idleValue = await change("idle-unload");
          await waitFor(() => Promise.resolve(requests.length >= 2), "a change after a refused save sent nothing");
          await waitForSaved(saveWin, "the change after a refused save was not saved");
          const second = requests[1].settings;
          check(
            "a change after a refused save re-sends the refused value with it",
            second.audio.maxRecordingSeconds === refusedValue &&
              second.engines.idleUnloadMinutes === idleValue &&
              savedJson().audio.maxRecordingSeconds === refusedValue &&
              savedJson().engines.idleUnloadMinutes === idleValue &&
              (await header()).retry === false,
            JSON.stringify({ sent: { max: second.audio.maxRecordingSeconds, idle: second.engines.idleUnloadMinutes } })
          );
          // Refused again: Retry sends the same form once more, unchanged.
          refuse = 1;
          const retriedValue = await change("max-seconds");
          await waitFor(() => header().then((h) => h.err && h.retry), "the second refusal never offered Retry");
          const before = requests.length;
          await run(`document.getElementById("save-retry").click(); true`);
          await waitFor(() => Promise.resolve(requests.length > before), "Retry sent nothing");
          await waitForSaved(saveWin, "Retry did not save");
          check(
            "Retry after a refused save sends the form again and saves it",
            requests[before].settings.audio.maxRecordingSeconds === retriedValue &&
              savedJson().audio.maxRecordingSeconds === retriedValue &&
              (await header()).retry === false,
            JSON.stringify({ sent: requests[before].settings.audio.maxRecordingSeconds, retriedValue })
          );
          // A save whose call rejects (the handler threw past wrap()): the
          // same, in the generic words, never Electron's raw rejection text.
          reject = 1;
          const rejectedValue = await change("max-seconds");
          const rejected = await waitFor(
            () =>
              run(`(() => {
                const el = document.getElementById("save-status");
                return el.classList.contains("err") && JSON.stringify({
                  text: el.textContent, title: el.title, retry: !document.getElementById("save-retry").hidden,
                });
              })()`),
            "a rejected save said nothing"
          ).then(JSON.parse);
          const beforeRetry = requests.length;
          await run(`document.getElementById("save-retry").click(); true`);
          await waitFor(
            () => Promise.resolve(requests.length > beforeRetry),
            "Retry after a rejected save sent nothing"
          );
          await waitForSaved(saveWin, "Retry after a rejected save did not save");
          check(
            "a save whose call rejects says it couldn't save in the generic words, and Retry saves it",
            rejected.text === "Could not save: Something went wrong. Open the error log from Settings for details." &&
              !/Error invoking remote method|fell over|settings\.json/.test(`${rejected.text} ${rejected.title}`) &&
              rejected.retry &&
              savedJson().audio.maxRecordingSeconds === rejectedValue,
            JSON.stringify(rejected)
          );
        } finally {
          ipcMain.removeHandler("settings:save");
          registerHandler("settings:save", realSave);
          await clickClose(saveWin);
        }
      }

      // A base URL is applied live too, but a pause in the middle of typing
      // one must not move its section to another server: main drops a
      // section's saved key when its origin changes. Typing a section's
      // address over a character at a time, with a save at every pause, and
      // ending on the same server keeps the key; leaving the field on
      // another server drops it. Each pause is forced (applyAgain) and waited
      // out, so the check doesn't depend on the 800 ms typing timer.
      {
        const urls = {
          stt: "http://127.0.0.1:8484/v1",
          cleanup: "http://127.0.0.1:11434/v1",
          commands: "https://llm.example/v1",
        };
        const seeded = settings.get();
        const withKeys = {
          ...seeded,
          stt: { ...seeded.stt, engine: "remote", baseUrl: urls.stt, apiKey: "sk-smoke-stt" },
          cleanup: {
            ...seeded.cleanup,
            enabled: true,
            engine: "remote",
            baseUrl: urls.cleanup,
            apiKey: "sk-smoke-cleanup",
          },
          commands: { ...seeded.commands, engine: "remote", baseUrl: urls.commands, apiKey: "sk-smoke-commands" },
        };
        await settings.sealKeys(withKeys);
        settings.save(withKeys);
        const { saveWin, run } = await openSaveWindow();
        const settle = () =>
          waitFor(
            () => run(`import("./settings.js").then((m) => !m.saveInFlight())`),
            "a base URL save never settled",
            1000
          );
        const pause = () => run(`import("./settings.js").then((m) => (m.applyAgain(), true))`).then(settle);
        try {
          for (const section of ["stt", "cleanup", "commands"]) {
            const id = `${section}-url`;
            const url = urls[section];
            const focused = await run(`(async () => {
              const { activateTab } = await import("./settings.js");
              const field = document.getElementById(${JSON.stringify(id)});
              activateTab(field.closest(".panel").id.replace(/^tab-/, ""));
              field.focus();
              field.select();
              return document.activeElement === field;
            })()`);
            const typeValue = (value) =>
              run(`(() => {
                const field = document.getElementById(${JSON.stringify(id)});
                field.value = ${JSON.stringify(value)};
                field.dispatchEvent(new InputEvent("input", { bubbles: true }));
                return true;
              })()`);
            const seen = [];
            for (let n = 1; n <= url.length; n++) {
              await typeValue(url.slice(0, n));
              await pause();
              if (!settings.get()[section].apiKey) seen.push(url.slice(0, n));
            }
            await typeValue(`${url}x`);
            await pause();
            await typeValue(url);
            await pause();
            await run(`document.getElementById(${JSON.stringify(id)}).blur(); true`);
            await settle();
            check(
              `typing the ${section} base URL over with pauses, back to the same server, keeps its key`,
              focused &&
                seen.length === 0 &&
                settings.get()[section].apiKey === `sk-smoke-${section}` &&
                settings.get()[section].baseUrl === url,
              JSON.stringify({ focused, lostAt: seen[0], baseUrl: settings.get()[section].baseUrl })
            );
            // The window losing focus (switching apps to copy an address)
            // blurs the field without leaving it: still mid-edit.
            await run(`document.getElementById(${JSON.stringify(id)}).focus(); true`);
            await typeValue("http://12");
            const stillActive = await run(`(() => {
              const field = document.getElementById(${JSON.stringify(id)});
              field.dispatchEvent(new FocusEvent("blur"));
              field.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
              return document.activeElement === field;
            })()`);
            await pause();
            const keptOnDeactivate =
              settings.get()[section].apiKey === `sk-smoke-${section}` && settings.get()[section].baseUrl === url;
            await typeValue(url);
            await run(`document.getElementById(${JSON.stringify(id)}).blur(); true`);
            await settle();
            check(
              `the window losing focus mid-edit doesn't apply a half-typed ${section} base URL`,
              stillActive && keptOnDeactivate && settings.get()[section].apiKey === `sk-smoke-${section}`,
              JSON.stringify({ stillActive, keptOnDeactivate, baseUrl: settings.get()[section].baseUrl })
            );
            // Another server: held while typing, applied (and the key dropped)
            // once the field is left.
            await run(`document.getElementById(${JSON.stringify(id)}).focus(); true`);
            await typeValue("https://elsewhere.example/v1");
            await pause();
            const heldWhileTyping = settings.get()[section].apiKey === `sk-smoke-${section}`;
            await run(`document.getElementById(${JSON.stringify(id)}).blur(); true`);
            await waitFor(
              () => Promise.resolve(settings.get()[section].baseUrl === "https://elsewhere.example/v1"),
              `leaving the ${section} base URL field never applied it`,
              1000
            );
            await settle();
            check(
              `pointing ${section} at another server drops its key once the field is left`,
              heldWhileTyping && settings.get()[section].apiKey === "",
              JSON.stringify({ heldWhileTyping, key: Boolean(settings.get()[section].apiKey) })
            );
            // A change (Enter) ends the edit too, without leaving the field;
            // typing on from there is held again.
            await run(`document.getElementById(${JSON.stringify(id)}).focus(); true`);
            await typeValue("https://second.example/v1");
            await run(
              `document.getElementById(${JSON.stringify(id)}).dispatchEvent(new Event("change", { bubbles: true })); true`
            );
            await waitFor(
              () => Promise.resolve(settings.get()[section].baseUrl === "https://second.example/v1"),
              `a change in the ${section} base URL field never applied it`,
              1000
            );
            await settle();
            await typeValue("http://1");
            await pause();
            const heldAfterChange = settings.get()[section].baseUrl;
            await typeValue("https://second.example/v1");
            await run(`document.getElementById(${JSON.stringify(id)}).blur(); true`);
            await settle();
            check(
              `a change applies the ${section} base URL in place, and later typing is held again`,
              heldAfterChange === "https://second.example/v1",
              JSON.stringify({ heldAfterChange })
            );
          }
        } finally {
          await clickClose(saveWin);
          const after = settings.get();
          settings.save({
            ...after,
            stt: { ...after.stt, engine: seeded.stt.engine, baseUrl: seeded.stt.baseUrl, apiKey: "" },
            cleanup: {
              ...after.cleanup,
              enabled: seeded.cleanup.enabled,
              engine: seeded.cleanup.engine,
              baseUrl: seeded.cleanup.baseUrl,
              apiKey: "",
            },
            commands: {
              ...after.commands,
              engine: seeded.commands.engine,
              baseUrl: seeded.commands.baseUrl,
              apiKey: "",
            },
          });
        }
      }

      // A number field applies once its edit ends (change, Enter, leaving
      // it, closing), never on a typing pause: backspacing "30" days to "3"
      // on the way to "14" never saves 3, which would prune kept recordings.
      // A save made mid-edit (a pause, Retry, a landed download) sends the
      // saved value, and the field being typed in is never rewritten.
      {
        settings.save({
          ...settings.get(),
          recordings: { ...settings.get().recordings, maxAgeDays: 30, maxMegabytes: 1024 },
          audio: { ...settings.get().audio, maxRecordingSeconds: 300 },
        });
        const sent = [];
        const recordedSave = settings.save;
        settings.save = (next) => {
          sent.push({
            days: next.recordings?.maxAgeDays,
            mb: next.recordings?.maxMegabytes,
            seconds: next.audio?.maxRecordingSeconds,
          });
          return recordedSave(next);
        };
        const { saveWin, run } = await openSaveWindow();
        const settled = () =>
          waitFor(
            () => run(`import("./settings.js").then((m) => !m.saveInFlight())`),
            "a number field save never settled",
            1000
          ).catch(() => false);
        // A typing pause, and every other save mid-edit: forced here.
        const pauseThenSave = async () => {
          await sleep(900);
          await run(`import("./settings.js").then((m) => (m.applyAgain(), true))`);
          await settled();
        };
        const focus = (id) =>
          run(`(async () => {
            const { activateTab } = await import("./settings.js");
            const field = document.getElementById(${JSON.stringify(id)});
            activateTab(field.closest(".panel").id.replace(/^tab-/, ""));
            for (let fold = field.closest("details"); fold; fold = fold.parentElement?.closest("details")) {
              fold.open = true;
            }
            field.focus();
            return document.activeElement === field;
          })()`);
        const typeValue = (id, value) =>
          run(`(() => {
            const field = document.getElementById(${JSON.stringify(id)});
            field.value = ${JSON.stringify(value)};
            field.dispatchEvent(new InputEvent("input", { bubbles: true }));
            return true;
          })()`);
        const shown = (id) => run(`document.getElementById(${JSON.stringify(id)}).value`);
        try {
          // Days: 30, backspaced to 3, a pause, an app switch, then 14 by change.
          const daysFocused = await focus("recordings-days");
          await typeValue("recordings-days", "3");
          await pauseThenSave();
          const daysAfterPause = { disk: settings.get().recordings.maxAgeDays, shown: await shown("recordings-days") };
          await run(`(() => {
            const field = document.getElementById("recordings-days");
            field.dispatchEvent(new FocusEvent("blur"));
            field.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
            return true;
          })()`);
          await pauseThenSave();
          const daysAfterSwitch = settings.get().recordings.maxAgeDays;
          await typeValue("recordings-days", "14");
          await run(
            `document.getElementById("recordings-days").dispatchEvent(new Event("change", { bubbles: true })); true`
          );
          const daysApplied = await waitFor(
            () => Promise.resolve(settings.get().recordings.maxAgeDays === 14),
            "a deliberate change to the days never applied",
            1500
          ).catch(() => false);
          await settled();
          check(
            "a typing pause in a recordings limit never applies the half-typed value; a change does",
            daysFocused &&
              daysAfterPause.disk === 30 &&
              daysAfterPause.shown === "3" &&
              daysAfterSwitch === 30 &&
              daysApplied &&
              !sent.some((s) => s.days === 3),
            JSON.stringify({ daysFocused, daysAfterPause, daysAfterSwitch, daysApplied, sent })
          );
          // Megabytes: 1024 backspaced through 102 and 10, then 2048 by Enter.
          await focus("recordings-mb");
          await typeValue("recordings-mb", "102");
          await pauseThenSave();
          await typeValue("recordings-mb", "10");
          await pauseThenSave();
          const mbHeld = settings.get().recordings.maxMegabytes;
          await typeValue("recordings-mb", "2048");
          await run(`(() => {
            const field = document.getElementById("recordings-mb");
            field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
            return true;
          })()`);
          const mbApplied = await waitFor(
            () => Promise.resolve(settings.get().recordings.maxMegabytes === 2048),
            "Enter in the megabytes field never applied it",
            1500
          ).catch(() => false);
          await settled();
          check(
            "backspacing the recordings size limit with pauses saves nothing until Enter",
            mbHeld === 1024 && mbApplied && !sent.some((s) => s.mb === 102 || s.mb === 50 || s.mb === 10),
            JSON.stringify({ mbHeld, mbApplied, sent })
          );
          // Max dictation length: "3" on the way to "300" isn't rewritten to 10.
          await focus("max-seconds");
          await typeValue("max-seconds", "3");
          await pauseThenSave();
          const secondsShown = await shown("max-seconds");
          const secondsHeld = settings.get().audio.maxRecordingSeconds;
          await typeValue("max-seconds", "240");
          await run(`document.getElementById("max-seconds").blur(); true`);
          const secondsApplied = await waitFor(
            () => Promise.resolve(settings.get().audio.maxRecordingSeconds === 240),
            "leaving the max length field never applied it",
            1500
          ).catch(() => false);
          await settled();
          check(
            "the number field being typed in is never rewritten under the user, and applies once left",
            secondsShown === "3" && secondsHeld === 300 && secondsApplied && !sent.some((s) => s.seconds === 10),
            JSON.stringify({ secondsShown, secondsHeld, secondsApplied, sent })
          );
          // Closing the window mid-edit still sends what the field holds.
          await focus("recordings-days");
          await typeValue("recordings-days", "21");
          await clickClose(saveWin);
          const closedApplied = await waitFor(
            () => Promise.resolve(settings.get().recordings.maxAgeDays === 21),
            "closing mid-edit lost the number typed",
            1500
          ).catch(() => false);
          check("closing Settings mid-edit applies the number field as typed", closedApplied, JSON.stringify(sent));
        } finally {
          settings.save = recordedSave;
          if (!saveWin.isDestroyed()) await clickClose(saveWin);
        }
      }

      // An API key typed by hand, a character at a time with pauses and a
      // switch to another app halfway, is never stored half-typed: a save
      // mid-edit keeps the saved key, and the field keeps what was typed.
      // Leaving the field, Enter, or closing the window stores exactly the
      // full key, and only then does the field empty. A pasted key then
      // leaving the field works the same.
      {
        const seeded = settings.get();
        const withKey = {
          ...seeded,
          stt: { ...seeded.stt, engine: "remote", baseUrl: "http://127.0.0.1:8484/v1", apiKey: "sk-smoke-saved" },
        };
        await settings.sealKeys(withKey);
        settings.save(withKey);
        const sentKeys = [];
        const recordedSave = settings.save;
        settings.save = (next) => {
          sentKeys.push(next.stt?.apiKey);
          return recordedSave(next);
        };
        const { saveWin, run } = await openSaveWindow();
        const settled = () =>
          waitFor(
            () => run(`import("./settings.js").then((m) => !m.saveInFlight())`),
            "a key field save never settled",
            1000
          ).catch(() => false);
        const pauseThenSave = async () => {
          await sleep(900);
          await run(`import("./settings.js").then((m) => (m.applyAgain(), true))`);
          await settled();
        };
        const focusKey = () =>
          run(`(async () => {
            const { activateTab } = await import("./settings.js");
            const field = document.getElementById("stt-key");
            activateTab(field.closest(".panel").id.replace(/^tab-/, ""));
            for (let fold = field.closest("details"); fold; fold = fold.parentElement?.closest("details")) {
              fold.open = true;
            }
            field.focus();
            return document.activeElement === field;
          })()`);
        const typeKey = (value, inputType = "insertText") =>
          run(`(() => {
            const field = document.getElementById("stt-key");
            field.value = ${JSON.stringify(value)};
            field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: ${JSON.stringify(inputType)} }));
            return true;
          })()`);
        const shownKey = () => run(`document.getElementById("stt-key").value`);
        // Stored once the field is left, and the field emptied after.
        const storedThenEmptied = async (key) => {
          const stored = await waitFor(
            () => Promise.resolve(settings.get().stt.apiKey === key),
            `the key ${key} was never stored`,
            1500
          ).catch(() => false);
          await settled();
          const emptied = await waitFor(
            () => shownKey().then((v) => v === ""),
            "the key field never emptied",
            1000
          ).catch(() => false);
          return { stored, emptied };
        };
        try {
          const full = "sk-typed-by-hand-123";
          const focused = await focusKey();
          const leaks = [];
          for (let n = 1; n <= full.length; n++) {
            await typeKey(full.slice(0, n));
            // Halfway, the user switches apps to look at the rest of the key.
            if (n === Math.floor(full.length / 2)) {
              await run(`(() => {
                const field = document.getElementById("stt-key");
                field.dispatchEvent(new FocusEvent("blur"));
                field.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
                return true;
              })()`);
            }
            if (n % 4 === 0 || n === Math.floor(full.length / 2)) {
              await pauseThenSave();
              const shown = await shownKey();
              if (settings.get().stt.apiKey !== "sk-smoke-saved" || shown !== full.slice(0, n)) {
                leaks.push({ n, stored: settings.get().stt.apiKey, shown });
              }
            }
          }
          await run(`document.getElementById("stt-key").blur(); true`);
          const typed = await storedThenEmptied(full);
          check(
            "a key typed with pauses and an app switch is stored only when the field is left, and exactly",
            focused &&
              leaks.length === 0 &&
              typed.stored &&
              typed.emptied &&
              sentKeys.every((key) => key === "sk-smoke-saved" || key === full),
            JSON.stringify({ focused, leaks, typed, sentKeys })
          );
          // Pasted, then the field left.
          await focusKey();
          await typeKey("sk-pasted-key-456", "insertFromPaste");
          await pauseThenSave();
          const pastedHeld = settings.get().stt.apiKey === full;
          await run(`document.getElementById("stt-key").blur(); true`);
          const pasted = await storedThenEmptied("sk-pasted-key-456");
          check(
            "a pasted key is stored once the field is left",
            pastedHeld && pasted.stored && pasted.emptied,
            JSON.stringify({ pastedHeld, pasted })
          );
          // Enter applies it in place.
          await focusKey();
          await typeKey("sk-entered-789");
          await run(`(() => {
            const field = document.getElementById("stt-key");
            field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
            return true;
          })()`);
          const entered = await storedThenEmptied("sk-entered-789");
          check("Enter in a key field stores the key", entered.stored && entered.emptied, JSON.stringify(entered));
          // Closing the window mid-edit stores it.
          await focusKey();
          await typeKey("sk-closed-000");
          await clickClose(saveWin);
          const closed = await waitFor(
            () => Promise.resolve(settings.get().stt.apiKey === "sk-closed-000"),
            "closing mid-edit lost the typed key",
            1500
          ).catch(() => false);
          check("closing Settings mid-edit stores the key as typed", closed, JSON.stringify(sentKeys));
        } finally {
          settings.save = recordedSave;
          if (!saveWin.isDestroyed()) await clickClose(saveWin);
          const after = settings.get();
          settings.save({
            ...after,
            stt: { ...after.stt, engine: seeded.stt.engine, baseUrl: seeded.stt.baseUrl, apiKey: "" },
          });
        }
      }

      // An edit held back from a save in flight, then ended (the field left)
      // before that save's answer, is sent next: the answer must not count
      // it as sent. For a number field and a key field.
      {
        const seeded = settings.get();
        settings.save({
          ...seeded,
          stt: { ...seeded.stt, engine: "remote", baseUrl: "http://127.0.0.1:8484/v1" },
          recordings: { ...seeded.recordings, maxAgeDays: 30 },
        });
        const { saveWin, run } = await openSaveWindow();
        const results = {};
        try {
          for (const [id, value, stored] of [
            ["recordings-days", "45", () => settings.get().recordings.maxAgeDays === 45],
            ["stt-key", "sk-ended-meanwhile", () => settings.get().stt.apiKey === "sk-ended-meanwhile"],
          ]) {
            const hold = holdFirstSave();
            try {
              await run(`(async () => {
                const { activateTab } = await import("./settings.js");
                const field = document.getElementById(${JSON.stringify(id)});
                activateTab(field.closest(".panel").id.replace(/^tab-/, ""));
                for (let fold = field.closest("details"); fold; fold = fold.parentElement?.closest("details")) {
                  fold.open = true;
                }
                field.focus();
                field.value = ${JSON.stringify(value)};
                field.dispatchEvent(new InputEvent("input", { bubbles: true }));
                (await import("./settings.js")).applyAgain();
                return true;
              })()`);
              await waitFor(() => Promise.resolve(hold.calls() >= 1), `the ${id} save never went out`, 1500).catch(
                () => false
              );
              await run(`document.getElementById(${JSON.stringify(id)}).blur(); true`);
              hold.release();
              results[id] = await waitFor(
                () => Promise.resolve(stored()),
                `the ${id} edit ended during a save was never sent`,
                2000
              ).catch(() => false);
              await waitFor(
                () => run(`import("./settings.js").then((m) => !m.saveInFlight())`),
                "the save never settled",
                1000
              ).catch(() => false);
            } finally {
              hold.release();
              hold.restore();
            }
          }
          check(
            "an edit ended while a save that held it back is in flight is sent next",
            results["recordings-days"] === true && results["stt-key"] === true,
            JSON.stringify(results)
          );
        } finally {
          if (!saveWin.isDestroyed()) await clickClose(saveWin);
          const after = settings.get();
          settings.save({
            ...after,
            stt: { ...after.stt, engine: seeded.stt.engine, baseUrl: seeded.stt.baseUrl, apiKey: "" },
          });
        }
      }

      // A change queued behind a save still in flight is sent when the
      // window closes, and lands after that save.
      {
        const hold = holdFirstSave();
        try {
          const { saveWin, run } = await openSaveWindow();
          await run(`import("./settings.js").then((m) => (m.applyAgain(), true)); true`);
          await waitFor(() => Promise.resolve(hold.calls() === 1), "the first save never reached main");
          await run(`(() => {
            const field = document.getElementById("max-seconds");
            field.value = String(Number(field.value) === 600 ? 590 : 600);
            field.dispatchEvent(new Event("change", { bubbles: true }));
          })()`);
          const typed = Number(await run(`document.getElementById("max-seconds").value`));
          await sleep(300); // past the save delay: queued behind the held save
          const queued = await run(`import("./settings.js").then((m) => m.saveQueuedBehind())`);
          saveWin.close();
          await waitFor(() => Promise.resolve(saveWin.isDestroyed()), "Settings did not close");
          hold.release();
          await waitFor(
            () => savedJson().audio.maxRecordingSeconds === typed,
            "closing lost a change queued behind a save in flight",
            300
          );
          check(
            "closing during a save in flight still sends the change queued behind it",
            queued && savedJson().audio.maxRecordingSeconds === typed,
            JSON.stringify({ queued, typed, saved: savedJson().audio.maxRecordingSeconds })
          );
        } finally {
          hold.release();
          hold.restore();
        }
      }

      // A hotkey captured while a save is in flight survives that save's
      // answer replacing the form's settings, and is applied right after.
      {
        const hold = holdFirstSave();
        try {
          const { saveWin, run } = await openSaveWindow();
          await run(`import("./settings.js").then((m) => (m.applyAgain(), true)); true`);
          await waitFor(() => Promise.resolve(hold.calls() === 1), "the first save never reached main");
          await run(`(async () => {
            const { current } = await import("./settings/state.js");
            current.pauseHotkey = "Ctrl+Alt+F8";
            document.getElementById("pause-hotkey").value = displayHotkey("Ctrl+Alt+F8");
            document.dispatchEvent(new KeyboardEvent("keyup"));
          })()`);
          hold.release();
          await waitFor(
            () => savedJson().pauseHotkey === "Ctrl+Alt+F8",
            "a hotkey captured during a save was lost",
            300
          );
          check(
            "a hotkey captured while a save is in flight is kept and applied",
            savedJson().pauseHotkey === "Ctrl+Alt+F8" &&
              (await run(`import("./settings/state.js").then(({ current }) => current.pauseHotkey === "Ctrl+Alt+F8")`)),
            JSON.stringify({ saved: savedJson().pauseHotkey })
          );
          saveWin.close();
          await waitFor(() => Promise.resolve(saveWin.isDestroyed()), "Settings did not close");
        } finally {
          hold.release();
          hold.restore();
          settings.save({ ...settings.get(), pauseHotkey: "" });
        }
      }

      // L1 (epic #427): a voice command hotkey that fails to register is not
      // a green "Saved". Main keeps it saved, so the form has nothing unsaved.
      {
        const { saveWin, run } = await openSaveWindow();
        const realSave = invokeHandlers.get("settings:save");
        ipcMain.removeHandler("settings:save");
        registerHandler("settings:save", async (...args) => ({
          ...(await realSave(...args)),
          commandsHotkey: { ok: false, error: "That combination is taken" },
        }));
        try {
          await run(`(() => {
            const field = document.getElementById("max-seconds");
            field.value = String(Number(field.value) === Number(field.max) ? Number(field.value) - 1 : Number(field.value) + 1);
            field.dispatchEvent(new Event("change", { bubbles: true }));
          })()`);
          const status = JSON.parse(
            await waitFor(
              () =>
                run(`(async () => {
            const { formSent } = await import("./settings.js");
            const el = document.getElementById("save-status");
            return el.classList.contains("err") && JSON.stringify({ text: el.textContent, className: el.className, dirty: !formSent() });
          })()`),
              "a failed voice command hotkey never reported"
            )
          );
          check(
            "a failed voice command hotkey shows as a failure, not Saved",
            status.text === "Saved, but the voice command hotkey could not be registered" && status.dirty === false,
            JSON.stringify(status)
          );
        } finally {
          ipcMain.removeHandler("settings:save");
          registerHandler("settings:save", realSave);
        }
        await clickClose(saveWin);
      }

      // M4 (epic #427): a load that fails (here the IPC guard's refusal
      // shape) says so, leaves no dead form to type into, and still closes;
      // Retry loads the page once the failure is gone.
      {
        const realGet = invokeHandlers.get("settings:get");
        const failing = async () => {
          ipcMain.removeHandler("settings:get");
          registerHandler("settings:get", () => ({ ok: false, error: "not allowed" }));
          try {
            const failWin = windows.openSettings();
            await waitForLoad(failWin.webContents);
            const failed = JSON.parse(
              await waitFor(
                () =>
                  failWin.webContents.executeJavaScript(
                    `(() => {
              const status = document.getElementById("save-status");
              return status.classList.contains("err") && JSON.stringify({
                text: status.textContent, inert: document.querySelector("main").inert,
                retry: !!document.querySelector("header .load-retry"),
              });
            })()`,
                    true
                  ),
                "a failed Settings load said nothing"
              )
            );
            return { failWin, failed };
          } finally {
            ipcMain.removeHandler("settings:get");
            registerHandler("settings:get", realGet);
          }
        };
        const first = await failing();
        check(
          "a Settings load that fails says why, offers Retry, and leaves the form inert",
          first.failed.text === "Couldn't load your settings: not allowed" && first.failed.inert && first.failed.retry,
          JSON.stringify(first.failed)
        );
        await clickClose(first.failWin);
        check("a Settings window that failed to load still closes", first.failWin.isDestroyed());
        const second = await failing();
        await second.failWin.webContents.executeJavaScript(
          `setTimeout(() => document.querySelector("header .load-retry").click()); true`,
          true
        );
        const retried = await waitFor(
          () =>
            !second.failWin.isDestroyed() &&
            second.failWin.webContents.executeJavaScript(
              `import("./settings/state.js").then(({ formReady }) => formReady &&
            !document.querySelector("main").inert && !document.querySelector("header .load-retry"))`,
              true
            ),
          "Retry never loaded Settings",
          300
        ).catch(() => false);
        check("Retry loads Settings once the failure is gone", retried === true);
        await clickClose(second.failWin);
      }

      // A plain Save whose own settings:changed rewrites the dictionary and
      // output controls mid-save is still "Saved": blank lines, duplicates,
      // padding and a removed word come back from the merge unchanged.
      {
        const beforeEdit = settings.get();
        const { saveWin, run } = await openSaveWindow();
        await run(`(() => {
          const field = document.getElementById("cleanup-dictionary");
          const kept = field.value.split("\\n").filter((line) => line.trim()).slice(1);
          field.value = ["", "  Padded  ", "dupe", "dupe", ...kept, ""].join("\\n");
          field.dispatchEvent(new Event("input", { bubbles: true }));
          document.querySelector('input[name="output-mode"]:not(:checked)').click();
          import("./settings.js").then((m) => { document.getElementById("save-status").className = "status save-line"; m.applyAgain(); return true; });
        })()`);
        await savedThenClose(saveWin, "a dictionary and output edit never reported Saved");
        check(
          "a Save that rewrites the dictionary and output mode still says Saved",
          savedJson().cleanup.dictionary.includes("Padded") && savedJson().cleanup.dictionary.includes("dupe"),
          JSON.stringify(savedJson().cleanup.dictionary)
        );
        // Later checks read the output mode and dictionary; put them back.
        const after = settings.get();
        settings.save({
          ...after,
          output: beforeEdit.output,
          cleanup: { ...after.cleanup, dictionary: beforeEdit.cleanup.dictionary },
        });
      }

      // The same Save with its own settings:changed held until after the
      // reply, as happens under load: that echo must not replace "Saved"
      // with "Dictionary updated…" (the old intermittent smoke failure).
      {
        const beforeEdit = settings.get();
        const { saveWin, run } = await openSaveWindow();
        const realSend = windows.sendToForms;
        windows.sendToForms = (channel, payload) => {
          if (channel !== "settings:changed") return realSend(channel, payload);
          setTimeout(() => realSend(channel, payload), 300);
        };
        let after;
        try {
          await run(`(() => {
            const field = document.getElementById("cleanup-dictionary");
            field.value = field.value + "\\nEchoTerm";
            field.dispatchEvent(new Event("change", { bubbles: true }));
          })()`);
          await waitForSaved(saveWin, "the late-echo save never reported Saved");
          await sleep(700);
          after = await run(
            `JSON.stringify([document.getElementById("save-status").className, document.getElementById("save-status").textContent])`
          );
        } finally {
          windows.sendToForms = realSend;
        }
        check(
          "a Save whose own settings:changed lands after its reply still says Saved",
          after === JSON.stringify(["status save-line ok", "Saved"]),
          after
        );
        await clickClose(saveWin);
        settings.save({
          ...settings.get(),
          cleanup: { ...settings.get().cleanup, dictionary: beforeEdit.cleanup.dictionary },
        });
      }

      // #335: Always replace stays editable with cleanup off, follows an
      // alias the correction window saved meanwhile without touching what
      // the user typed, saves both, and refuses a heard form with two owners.
      {
        const beforeEdit = settings.get();
        const { saveWin, run } = await openSaveWindow();
        const usable = await run(`(() => {
          const toggle = document.getElementById("cleanup-enabled");
          toggle.checked = false;
          toggle.dispatchEvent(new Event("change", { bubbles: true }));
          const field = document.getElementById("cleanup-aliases");
          field.value = "air heart, ear heart -> Earheart";
          field.dispatchEvent(new Event("input", { bubbles: true }));
          return !field.closest("[inert]") && !field.disabled;
        })()`);
        check("Always replace is editable with cleanup off", usable === true);
        const live = settings.get();
        settings.save({
          ...live,
          cleanup: { ...live.cleanup, aliases: [{ term: "kubectl", heard: ["cube cuddle"] }] },
        });
        const shown = await waitFor(
          () =>
            run(
              `(() => { const v = document.getElementById("cleanup-aliases").value; return v.includes("cube cuddle") && v; })()`
            ),
          "an alias saved elsewhere never reached the open form"
        );
        check(
          "an alias saved elsewhere is appended to the typed rules",
          shown === "air heart, ear heart -> Earheart\ncube cuddle -> kubectl",
          JSON.stringify(shown)
        );
        await run(
          `import("./settings.js").then((m) => { document.getElementById("save-status").className = "status save-line"; m.applyAgain(); return true; })`
        );
        await waitForSaved(saveWin, "the alias Save never reported Saved");
        check(
          "Save stores the typed and the concurrently saved aliases",
          JSON.stringify(savedJson().cleanup.aliases) ===
            JSON.stringify([
              { term: "Earheart", heard: ["air heart", "ear heart"] },
              { term: "kubectl", heard: ["cube cuddle"] },
            ]),
          JSON.stringify(savedJson().cleanup.aliases)
        );
        const singleBefore = savedJson().output.singleLine === true;
        await run(`(() => {
          const field = document.getElementById("cleanup-aliases");
          field.value += "\\nAir Heart -> Airheart";
          field.dispatchEvent(new Event("input", { bubbles: true }));
          const other = document.getElementById("output-single-line");
          other.checked = !other.checked;
          other.dispatchEvent(new Event("change", { bubbles: true }));
        })()`);
        await waitFor(
          () => savedJson().output.singleLine === !singleBefore,
          "a change beside an invalid alias was not applied",
          500
        );
        const refused = await waitFor(
          () =>
            run(`(() => {
          const error = document.getElementById("cleanup-aliases-error");
          return !error.hidden && JSON.stringify({ error: error.textContent, status: document.getElementById("save-status").textContent });
        })()`),
          "an invalid alias never showed its error"
        ).then(JSON.parse);
        check(
          "a heard form owned by another term is flagged under the field, naming the line, and not applied",
          /^Not applied — Always replace, line 3: “Air Heart” already becomes “Earheart”/.test(refused.error) &&
            savedJson().cleanup.aliases.length === 2,
          JSON.stringify(refused)
        );
        check(
          "an invalid alias doesn't hold back other changes",
          savedJson().output.singleLine === !singleBefore && /except Always replace/.test(refused.status),
          JSON.stringify(refused)
        );
        settings.save({ ...settings.get(), output: { ...settings.get().output, singleLine: singleBefore } });
        await clickClose(saveWin);
        const after = settings.get();
        settings.save({
          ...after,
          cleanup: { ...after.cleanup, enabled: beforeEdit.cleanup.enabled, aliases: beforeEdit.cleanup.aliases },
        });
      }

      // #336: formatting rules are added, edited and removed in the real
      // window, saved normalized (www. stripped, duplicates and wildcards
      // dropped), and shown again from disk.
      {
        const beforeEdit = settings.get();
        const { saveWin, run } = await openSaveWindow();
        const ok = await run(`(() => {
          const set = (el, value) => { el.value = value; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); };
          const defaultSelect = document.getElementById("format-default");
          set(defaultSelect, "chat");
          for (const [type, value, style] of [["host", "https://www.GitHub.com/x", "code-safe"], ["host", "github.com", "email"], ["host", "*.evil.com", "email"], ["app", "com.apple.Terminal", "code-safe"]]) {
            document.getElementById("format-add").click();
            const row = document.querySelector("#format-rules .format-rule:last-child");
            const [t, v, st] = row.querySelectorAll("select, input");
            set(t, type); set(v, value); set(st, style);
          }
          document.querySelector("#format-rules .format-rule:last-child button").click();
          document.querySelector("#format-rules .format-rule:last-child button").click();
          return document.querySelectorAll("#format-rules .format-rule").length === 2;
        })()`);
        check("rule rows can be added and removed", ok === true);
        await run(
          `import("./settings.js").then((m) => { document.getElementById("save-status").className = "status save-line"; m.applyAgain(); return true; })`
        );
        await waitForSaved(saveWin, "the formatting Save never reported Saved");
        const saved = savedJson().formatting;
        check(
          "Save stores the normalized rules and the default",
          saved.defaultStyle === "chat" &&
            saved.rules.length === 1 &&
            saved.rules[0].scope.type === "host" &&
            saved.rules[0].scope.value === "github.com" &&
            saved.rules[0].style === "code-safe",
          JSON.stringify(saved)
        );
        await clickClose(saveWin);
        const after = settings.get();
        settings.save({ ...after, formatting: beforeEdit.formatting });
      }

      // #334: Snippets are created, searched and edited in the real window, a
      // snippet saved elsewhere meanwhile joins the list without losing the
      // typed one, Save stores both, a reopened window shows them, and a bad
      // tag or a half-edited snippet blocks Save.
      {
        const beforeEdit = settings.get();
        const { saveWin, run } = await openSaveWindow();
        const body = "Ada Lovelace\n  12 Analytical Way\n\nOn {{date}}";
        const created = await run(`(() => {
          const set = (id, value) => {
            const el = document.getElementById(id);
            el.value = value;
            el.dispatchEvent(new Event("input", { bubbles: true }));
          };
          document.getElementById("snippet-new").click();
          set("snippet-triggers", "my address\\nhome address");
          set("snippet-content", ${JSON.stringify(body)});
          const preview = document.getElementById("snippet-preview").textContent;
          document.getElementById("snippet-apply").click();
          return {
            preview,
            rows: [...document.querySelectorAll("#snippet-list li")].map((li) => li.textContent),
            editorHidden: document.getElementById("snippet-editor").hidden,
          };
        })()`);
        check(
          "a new snippet is added to the list with a rendered preview",
          created.editorHidden &&
            created.rows.length === 1 &&
            /my address · home address/.test(created.rows[0]) &&
            /On \d{4}-\d{2}-\d{2}$/.test(created.preview) &&
            !created.preview.includes("{{"),
          JSON.stringify(created)
        );
        const live = settings.get();
        settings.save({ ...live, snippets: [{ id: "snp_elsewhere", triggers: ["sign off"], content: "Best,\nAda" }] });
        await waitFor(
          () => run(`document.querySelectorAll("#snippet-list li").length === 2`),
          "a snippet saved elsewhere never reached the open list"
        );
        const searched = await run(`(() => {
          const search = document.getElementById("snippet-search");
          search.value = "sign";
          search.dispatchEvent(new Event("input", { bubbles: true }));
          const shown = document.querySelectorAll("#snippet-list li").length;
          search.value = "";
          search.dispatchEvent(new Event("input", { bubbles: true }));
          return shown;
        })()`);
        check("search narrows the list to matching triggers or text", searched === 1, String(searched));
        await run(`(() => {
          document.getElementById("snippet-new").click();
          document.getElementById("snippet-triggers").value = "bad tag";
          document.getElementById("snippet-content").value = "x {{nope}}";
          document.getElementById("snippet-apply").click();
          return true;
        })()`);
        // Apply waits out a save in flight (whenSaved), so the error can land a tick later.
        const blocked = await waitFor(
          () => run(`document.getElementById("snippet-error").textContent`),
          "the unknown-tag error never appeared"
        ).catch(() => run(`document.getElementById("snippet-error").textContent`));
        check("an unknown tag is refused where it is typed", /Unknown tag {{nope}}/.test(blocked), blocked);
        await run(
          `import("./settings.js").then((m) => { document.getElementById("save-status").className = "status save-line"; m.applyAgain(); return true; }); true`
        );
        const halfEdited = await waitFor(
          () =>
            run(
              `import("./settings.js").then((m) => { const s = document.getElementById("save-status"); return !m.saveInFlight() && s.className !== "status save-line" && s.textContent; })`
            ),
          "a save with a snippet half-edited never settled"
        );
        check(
          "a half-edited snippet never reaches disk, and doesn't block a save",
          !/Not saved|Could not save/.test(halfEdited) &&
            savedJson().snippets.every((r) => !r.triggers.includes("bad tag")),
          JSON.stringify({ halfEdited, snippets: savedJson().snippets })
        );
        await run(
          `document.getElementById("snippet-cancel").click(); import("./settings.js").then((m) => { document.getElementById("save-status").className = "status save-line"; m.applyAgain(); return true; })`
        );
        await waitForSaved(saveWin, "the snippet Save never reported Saved");
        const stored = savedJson().snippets;
        check(
          "Save stores the typed snippet exactly beside the one saved elsewhere",
          stored.length === 2 &&
            stored.some((r) => r.content === body && r.triggers.join("|") === "my address|home address") &&
            stored.some((r) => r.id === "snp_elsewhere"),
          JSON.stringify(stored)
        );
        await clickClose(saveWin);
        const reopened = await openSaveWindow();
        const rows = await reopened.run(`document.querySelectorAll("#snippet-list li").length`);
        check("a reopened Settings window lists the saved snippets", rows === 2, String(rows));
        await reopened.run(`(() => {
          document.querySelector("#snippet-list li button").click();
          document.getElementById("snippet-delete").click();
          import("./settings.js").then((m) => { document.getElementById("save-status").className = "status save-line"; m.applyAgain(); return true; });
        })()`);
        await waitForSaved(reopened.saveWin, "the snippet delete never reported Saved");
        check(
          "deleting a snippet and saving removes it from disk",
          savedJson().snippets.length === 1,
          JSON.stringify(savedJson().snippets)
        );
        await clickClose(reopened.saveWin);
        settings.save({ ...settings.get(), snippets: beforeEdit.snippets });
      }

      // An open snippet draft isn't lost when Settings goes away. While it is
      // open the header says it isn't saved yet, through unrelated saves. A
      // complete draft (every required field filled, and valid) is saved with
      // the rest when the window closes, or when a quit holds it; an
      // incomplete one is dropped, and main logs the drop (not the text).
      {
        const beforeDrafts = settings.get();
        const logger = require("../main/util/logger");
        const realWarn = logger.warn;
        const warnings = [];
        logger.warn = (...args) => {
          warnings.push(args.join(" "));
          return realWarn(...args);
        };
        const draft = (run, triggers, content) =>
          run(`(() => {
            const set = (id, value) => {
              const el = document.getElementById(id);
              el.value = value;
              el.dispatchEvent(new Event("input", { bubbles: true }));
            };
            document.getElementById("snippet-new").click();
            set("snippet-triggers", ${JSON.stringify(triggers)});
            set("snippet-content", ${JSON.stringify(content)});
            return true;
          })()`);
        const headerText = (run) => run(`document.getElementById("save-status").textContent`);
        const DRAFT_NOTE = "Snippet draft not saved yet — add it to keep it";
        const hasTrigger = (trigger) => (savedJson().snippets || []).some((r) => r.triggers.includes(trigger));
        try {
          // Closed with a complete draft, after an unrelated save.
          {
            const { saveWin, run } = await openSaveWindow();
            await draft(run, "draft on close", "Saved when the window closes");
            const shown = await headerText(run);
            await run(`(() => {
              const field = document.getElementById("max-seconds");
              const value = Number(field.value);
              field.value = String(value === Number(field.max) ? value - 1 : value + 1);
              field.dispatchEvent(new Event("change", { bubbles: true }));
              return true;
            })()`);
            const sentMax = Number(await run(`document.getElementById("max-seconds").value`));
            await waitFor(
              () => Promise.resolve(savedJson().audio.maxRecordingSeconds === sentMax),
              "the unrelated change beside a snippet draft was never saved",
              1000
            );
            await waitFor(
              () => run(`import("./settings.js").then((m) => !m.saveInFlight())`),
              "the save beside a snippet draft never settled"
            );
            const afterSave = await headerText(run);
            check(
              "while a snippet draft is open the header says it isn't saved yet, through an unrelated save",
              shown === DRAFT_NOTE && afterSave === DRAFT_NOTE && !hasTrigger("draft on close"),
              JSON.stringify({ shown, afterSave })
            );
            await clickClose(saveWin);
            await waitFor(
              () => Promise.resolve(hasTrigger("draft on close")),
              "a complete snippet draft was lost when Settings closed",
              300
            );
            check("closing Settings saves a complete snippet draft with the rest", hasTrigger("draft on close"));
          }
          // Closed with an incomplete draft: dropped, and the drop logged.
          {
            const { saveWin, run } = await openSaveWindow();
            const before = warnings.length;
            await draft(run, "half a draft", "");
            await clickClose(saveWin);
            await waitFor(
              () => Promise.resolve(warnings.length > before),
              "dropping an incomplete snippet draft was never logged",
              300
            );
            const logged = warnings.slice(before);
            check(
              "closing Settings drops an incomplete snippet draft and logs the drop, not its text",
              !hasTrigger("half a draft") &&
                logged.some((line) => /unfinished snippet draft/.test(line)) &&
                logged.every((line) => !line.includes("half a draft")),
              JSON.stringify(logged)
            );
          }
          // A quit with only a complete draft open: held until it is saved.
          {
            const { saveWin, run } = await openSaveWindow();
            let dirtyReported = false;
            const onDirty = (event, dirty) => {
              if (event.sender === saveWin.webContents && dirty === true) dirtyReported = true;
            };
            ipcMain.on("settings:dirty", onDirty);
            try {
              await draft(run, "draft on quit", "Saved when a quit holds Settings");
              await waitFor(
                () => Promise.resolve(dirtyReported),
                "an open snippet draft was never reported pending",
                1000
              );
              let closedWith = null;
              const held = windows.requestSettingsClose({
                onClosed: () => {
                  closedWith = hasTrigger("draft on quit");
                },
              });
              await waitFor(() => Promise.resolve(closedWith !== null), "the held quit never went on", 1000);
              check(
                "a quit with a complete snippet draft open is held until the draft is saved",
                held === false && closedWith === true && saveWin.isDestroyed(),
                JSON.stringify({ held, closedWith })
              );
            } finally {
              ipcMain.removeListener("settings:dirty", onDirty);
            }
          }
        } finally {
          logger.warn = realWarn;
          settings.save({ ...settings.get(), snippets: beforeDrafts.snippets });
        }
      }

      // An edit made while the save is in flight is not in what was saved:
      // Save must say so instead of "Saved", and disk keeps the sent value.
      // Cover a plain field and a limit that the response used to overwrite.
      for (const { id, readSaved, nextValue } of [
        {
          id: "stt-language",
          readSaved: () => savedJson().stt.language,
          nextValue: (value) => (value === "fr" ? "de" : "fr"),
        },
        {
          id: "max-seconds",
          readSaved: () => savedJson().audio.maxRecordingSeconds,
          nextValue: (value) => (value === 300 ? 600 : 300),
        },
      ]) {
        const { saveWin, run } = await openSaveWindow();
        const before = readSaved();
        const typed = nextValue(before);
        const realSave = invokeHandlers.get("settings:save");
        let release;
        const held = new Promise((resolve) => {
          release = resolve;
        });
        let reached = false;
        ipcMain.removeHandler("settings:save");
        registerHandler("settings:save", async (...args) => {
          const reply = await realSave(...args);
          reached = true;
          await held;
          return reply;
        });
        try {
          await run(
            `import("./settings.js").then((m) => { document.getElementById("save-status").className = "status save-line"; m.applyAgain(); return true; }); true`
          );
          await waitFor(() => reached, "the held Save never reached main");
          await run(`(() => {
            const field = document.getElementById(${JSON.stringify(id)});
            field.value = ${JSON.stringify(typed)};
            field.dispatchEvent(new Event("input", { bubbles: true }));
          })()`);
          release();
          const during = await waitFor(
            () =>
              run(`(() => {
              const status = document.getElementById("save-status");
              return status.textContent.startsWith("Saved") && JSON.stringify({
                text: status.textContent,
                className: status.className,
                field: document.getElementById(${JSON.stringify(id)}).value,
              });
            })()`),
            "the held Save never finished"
          ).then(JSON.parse);
          await waitFor(() => readSaved() === typed, `${id}: the edit made while saving was never applied`, 500);
          check(
            `${id}: an edit made while saving survives and is applied right after it`,
            during.field === String(typed) && readSaved() === typed,
            JSON.stringify({ during, saved: readSaved() })
          );
        } finally {
          release();
          ipcMain.removeHandler("settings:save");
          registerHandler("settings:save", realSave);
        }
        await run(
          `import("./settings.js").then((m) => { document.getElementById("save-status").className = "status save-line"; m.applyAgain(); return true; }); true`
        );
        await savedThenClose(saveWin, `${id}: the second Save never reported Saved`);
        check(
          `${id}: a second Save persists the edit made during the first`,
          readSaved() === typed,
          JSON.stringify({ typed, saved: readSaved() })
        );
      }
      // Hold before the real handler: its settings:changed broadcast must not
      // erase edits made after Save, even before the response can reconcile.
      for (const field of ["output", "remind"]) {
        const cfg = settings.get();
        settings.save({
          ...cfg,
          output: { ...cfg.output, mode: "paste", restoreClipboard: true },
          updates: { ...cfg.updates, remind: true },
        });
        const { saveWin, run } = await openSaveWindow();
        const readSaved = () => (field === "output" ? savedJson().output.mode : savedJson().updates.remind);
        const sent = field === "output" ? "clipboard" : false;
        const edited = field === "output" ? "paste-copy" : true;
        const setField = (value) =>
          run(
            field === "output"
              ? `document.querySelector('input[name="output-mode"][value="${value}"]').click(); true`
              : `(() => { const el = document.getElementById("updates-remind"); el.checked = ${value}; el.dispatchEvent(new Event("change", { bubbles: true })); })()`
          );
        const readField = () =>
          run(
            field === "output"
              ? `document.querySelector('input[name="output-mode"]:checked').value`
              : `document.getElementById("updates-remind").checked`
          );
        const realSave = invokeHandlers.get("settings:save");
        let releaseSave;
        let releaseReply;
        const heldSave = new Promise((resolve) => {
          releaseSave = resolve;
        });
        const heldReply = new Promise((resolve) => {
          releaseReply = resolve;
        });
        let reached = false;
        ipcMain.removeHandler("settings:save");
        registerHandler("settings:save", async (...args) => {
          reached = true;
          await heldSave;
          const reply = await realSave(...args);
          await heldReply;
          return reply;
        });
        try {
          await setField(sent);
          await run(
            `import("./settings.js").then((m) => { document.getElementById("save-status").className = "status save-line"; m.applyAgain(); return true; }); true`
          );
          await waitFor(() => reached, "Save did not reach the held handler");
          await setField(edited);
          releaseSave();
          // Baseline advancement proves the renderer received the broadcast,
          // independently of the response, which is still held here.
          await waitFor(
            () =>
              run(
                `import("./settings/state.js").then(({ baseline }) => baseline.${field === "output" ? "outputMode" : "remind"} === ${JSON.stringify(sent)})`
              ),
            "save broadcast did not advance the baseline"
          );
          const broadcastValue = await readField();
          check(
            `${field}: save broadcast preserves a later edit and advances baseline`,
            broadcastValue === edited && readSaved() === sent,
            JSON.stringify({ shown: broadcastValue, saved: readSaved(), edited, sent })
          );
          releaseReply();
          await waitFor(
            () => run(`import("./settings.js").then((m) => !m.saveInFlight())`),
            "held response did not finish"
          );
          const responseValue = await readField();
          await waitFor(() => readSaved() === edited, `${field}: the later edit was never applied`, 500);
          check(
            `${field}: save response preserves the edit and applies it next`,
            responseValue === edited && readSaved() === edited,
            JSON.stringify({ shown: responseValue, saved: readSaved() })
          );
        } finally {
          releaseSave();
          releaseReply();
          ipcMain.removeHandler("settings:save");
          registerHandler("settings:save", realSave);
        }
        await run(
          `import("./settings.js").then((m) => { document.getElementById("save-status").className = "status save-line"; m.applyAgain(); return true; }); true`
        );
        await savedThenClose(saveWin, `${field}: second Save did not report Saved`);
        check(
          `${field}: second Save persists the edit protected from the broadcast`,
          readSaved() === edited,
          JSON.stringify({ saved: readSaved(), edited })
        );
      }
    } finally {
      settings.save = countedSave;
      // A failed case leaves its window open; close it so the next block starts clean.
      discardAndCloseSettings();
      const saved = settings.get();
      settings.save({
        ...saved,
        stt: { ...saved.stt, builtin: modelsBeforeSaves.stt },
        cleanup: { ...saved.cleanup, builtin: modelsBeforeSaves.cleanup },
      });
    }

    let usageMicRequests = 0;
    session.defaultSession.setPermissionRequestHandler((_contents, permission, respond) => {
      if (permission === "media") usageMicRequests++;
      respond(false);
    });
    try {
      await usageSmoke.checkUsage({ waitFor, check, savedThenClose, userData, invokeHandlers });
      check("opening and saving App statistics requests no microphone access", usageMicRequests === 0);
    } finally {
      installPermissionHandler(session.defaultSession);
    }
    await require("./wizard-smoke").checkWizard({
      waitFor,
      check,
      invokeHandlers,
      setDuckingStatus: (status) => {
        duckingStatus = status;
      },
    });
    await require("./correction-smoke").checkCorrection({ waitFor, check, savedThenClose });
    await require("./theme-smoke").checkTheme({ waitFor, check, savedThenClose, waitForSaved });
    await require("./i18n-smoke").checkI18n({ waitFor, check });

    // The i18n check closes Settings without waiting; Commands needs a fresh one.
    await waitFor(
      async () =>
        require("electron")
          .BrowserWindow.getAllWindows()
          .every((w) => w.isDestroyed() || !w.webContents.getURL().includes("settings.html")),
      "the Settings window did not finish closing"
    );
    await require("./palette-smoke").checkPalette({ waitFor, check, invokeHandlers });

    const failed = checks.filter((c) => !c.ok);
    console.log(`[settings-smoke] ${checks.length - failed.length}/${checks.length} checks passed`);
    app.exit(failed.length ? 1 : 0);
  } catch (err) {
    console.error("[settings-smoke] error:", err);
    app.exit(1);
  }
});
