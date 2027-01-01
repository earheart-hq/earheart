// Earheart entry point: app lifecycle, single-instance handling, and wiring
// between the hotkey, tray, windows and the dictation pipeline.

const { app, dialog, session, Menu, Notification, powerMonitor, ipcMain } = require("electron");
const { debugSwitchIn } = require("./util/debug-switches");

// A release never runs with a debugger attached (main/util/debug-switches.js):
// exit before the single-instance lock, a window or anything else exists.
// Development and the smokes run unpackaged and keep the switches.
const debugSwitch = app.isPackaged ? debugSwitchIn({ commandLine: app.commandLine }) : null;
if (debugSwitch) {
  console.error(`[earheart] --${debugSwitch} is not supported in a release build`);
  app.exit(1);
}
const settings = require("./settings");
const history = require("./history");
const recordings = require("./recordings");
const windows = require("./windows");
const wake = require("./wake");
const appearance = require("./appearance");
const i18n = require("./i18n");
const pipeline = require("./pipeline");
const commands = require("./commands");
const usage = require("./usage");
const hotkeys = require("./hotkeys");
const { createDoubleTap } = require("./double-tap");
const tray = require("./tray");
const ipc = require("./ipc");
const engines = require("./engines");
const engineChildGone = require("./engines/child-gone");
const autostart = require("./autostart");
const updates = require("./updates");
const ducking = require("./ducking");
const micProbe = require("./mic-probe");
const logger = require("./util/logger");
const deliver = require("./output/deliver");
const { pressEnter } = require("./output/press-enter");
const statusFile = require("./status-file");
const { createHost, LOADCHECK_TIMEOUT_MS } = require("./engines/host");
const { bindCustomModels } = require("./engines/catalog");
const {
  createNotifier,
  announceStartup,
  announcePromptOffer,
  startupDownloads,
  runStartupDownloads,
} = require("./setup-notices");
const { installPermissionHandler, disableSpellchecker, appMenuTemplate } = require("./window-guard");

const isSmokeTest = process.argv.includes("--smoke-test");
/** @type {ReturnType<typeof import("./palette").createPalette> | null} */
let palette = null;
// --hidden: the Windows and Linux login items pass it. macOS ignores login
// item arguments; startup asks autostart.wasOpenedAtLogin() there instead.
const startHidden = process.argv.includes("--hidden");
const startStats = process.argv.includes("--stats");
const startPalette = process.argv.includes("--palette");

// Single instance: a second `earheart --toggle` invocation forwards the
// toggle to the running app and exits. This is the fallback for Wayland
// desktops where the global-shortcuts portal is missing or refuses the bind
// (see main/hotkeys.js): add a system keyboard shortcut that runs
// `earheart --toggle`.
const gotLock = !debugSwitch && app.requestSingleInstanceLock();
// Startup awaits settings.init() (the keyring may take a while), so a second
// instance can arrive before the pipeline, windows and hotkeys are wired. Its
// request (the latest, if several) waits until startup is done.
let started = false;
/** @type {string[] | null} */
let pendingLaunch = null;

// Wired: answer a second instance that arrived during startup, and every
// later one directly. Reached at the end of startup, or after a late startup
// failure (onStartupFailure): everything onSecondInstance drives exists once
// the hotkeys are registered.
function answerSecondInstances() {
  started = true;
  if (pendingLaunch) {
    const argv = pendingLaunch;
    pendingLaunch = null;
    onSecondInstance(argv);
  }
}

/** @param {string[]} argv the second instance's command line */
function onSecondInstance(argv) {
  if (argv.includes("--toggle")) {
    if (pipeline.getState() !== "idle" || !windows.handleWizardShortcut(true)) pipeline.toggle();
  } else if (argv.includes("--tap")) {
    // Wayland: bind a system shortcut to `earheart --tap` to get the same
    // activation as the built-in hotkey, double-tap included. The press is
    // timestamped on arrival here, so process-spawn time is not in the gap.
    recordPress();
  } else if (argv.includes("--pause")) {
    pipeline.pauseToggle();
  } else if (argv.includes("--discard")) {
    pipeline.discard();
  } else if (argv.includes("--retry")) {
    pipeline.retryFailedTake();
  } else if (argv.includes("--stats")) {
    windows.openSettings({ section: "usage" });
  } else if (argv.includes("--palette")) {
    palette?.open();
  } else if (argv.includes("--command")) {
    // A voice command (#344) for desktops where global hotkeys are blocked.
    commands.begin().catch((err) => logger.warn(`voice command failed to start: ${err.message}`));
  } else if (argv.includes("--correct-last")) {
    openLastCorrection();
  } else if (argv.includes("--enter")) {
    // Send what was just pasted (the Stream Deck Enter key): Enter in the
    // focused app, through the paste keystroke's tools. Not while a take is
    // processing: its paste hasn't landed, so Enter would send without it.
    if (pipeline.getState() === "processing") {
      logger.info("--enter: a dictation is still processing, so no Enter was sent");
      return;
    }
    pressEnter().then(
      (outcome) => outcome === "self" && logger.info("--enter: Earheart is frontmost, so no Enter was sent"),
      (err) => logger.warn(`--enter failed: ${err.message}`)
    );
  } else {
    windows.openSettings();
  }
}

// Double-tap activation (main/double-tap.js). Only the record hotkey and
// `--tap` go through it; the tray and `--toggle` always toggle. Stopping works
// in either mode, so switching mode mid-dictation never strands a recording.
const doubleTap = createDoubleTap({
  getState: () => pipeline.getState(),
  start: () => pipeline.toggle(),
  stop: () => pipeline.toggle(),
  windowMs: () => settings.get().doubleTapWindowMs,
});

function recordPress() {
  if (pipeline.getState() === "idle" && windows.handleWizardShortcut()) return;
  if (settings.get().activationMode === "double-tap") doubleTap.press();
  else pipeline.toggle();
}

// The result of the last applyHotkeys() call — launch, save, or a save's
// rollback — kept so Settings can show it when it opens (settings:get).
/** @type {ReturnType<typeof hotkeys.toHotkeyResults> | null} */
let lastHotkeyStatus = null;

function openLastCorrection() {
  // A focusable editor must never steal the pending dictation's paste target.
  if (pipeline.isPaletteIdle()) tray.correctLast();
}

// Register the global hotkeys from settings. The record hotkey is required
// (empty is a misconfiguration); the pause and discard hotkeys are optional
// (empty simply leaves them unbound). Discard is only held while a dictation
// is live — see the armDiscard wiring in main().
/** @param {IpcSettings} cfg */
function applyHotkeys(cfg) {
  const slots = hotkeys.applyAll({
    record: cfg.hotkey,
    pause: cfg.pauseHotkey,
    discard: cfg.discardHotkey,
    correct: cfg.correctHotkey,
    palette: cfg.paletteHotkey,
    // Held by main/commands, which binds it after a save lands: no slot may
    // move onto it (it refuses a key a slot is saved with in turn).
    command: commands.getAccelerator(),
    onPalette: () => palette?.open(),
    onCorrect: openLastCorrection,
    onRecord: recordPress,
    onPause: () => pipeline.pauseToggle(),
    onDiscard: () => pipeline.discard(),
  });
  lastHotkeyStatus = hotkeys.toHotkeyResults(slots, cfg);
  return lastHotkeyStatus;
}

// Enter-to-stop (#338): Enter is held only while the preference is on, the
// state is recording and the microphone is really capturing (so never before
// it is ready, and released while paused). The grab releases itself before
// the stop fires.
let capturing = false;
let enterSpent = false; // this take's Enter was used; stays released until capture ends
function syncEnterToStop() {
  const recording = capturing && pipeline.getState() === "recording";
  if (!recording) enterSpent = false;
  const want = !!settings.get().enterToStop && recording && !enterSpent;
  hotkeys.armEnter(
    want,
    () => {
      enterSpent = true;
      pipeline.stopFromEnter();
    },
    commands.getAccelerator
  );
}

// Startup notices; clicking one opens Settings (see setup-notices.js).
const notifier = createNotifier({
  Notification,
  openSettings: () => windows.openSettings(),
  logger,
});

// Commands guidance must never bring a focusable window forward, including
// when the notification service is unavailable or a stale notice is clicked.
const commandsNotifier = createNotifier({
  Notification,
  openSettings: () => {},
  logger,
  settingsWhenUnsupported: false,
});

// The new-default-prompt notice opens Settings at the offer. Not news worth a
// Settings window on its own when notifications are unavailable: the offer
// waits in Settings → Words either way.
const promptNotifier = createNotifier({
  Notification,
  openSettings: () => windows.openSettings({ section: "cleanup" }),
  logger,
  settingsWhenUnsupported: false,
});

// Set once the tray and the hotkeys exist: from here the app can dictate,
// and what is left of startup is announcements and downloads.
let coreStarted = false;

// Startup threw part-way (a missing file, a broken module). Before the tray
// and hotkeys exist, what was set up is no usable app, and staying up would
// leave the user dictating into nothing with no idea why: record it, say so
// with the log's path, release what registered, and exit non-zero so a
// relaunch starts clean. After them, a failed notice or download is not worth
// losing a working app over (as with updates.init below): log it and say so
// in a notice. A smoke test always fails loudly. Plain English: i18n itself
// may be what failed.
/** @param {unknown} err whatever startup threw */
function onStartupFailure(err) {
  const detail = /** @type {Error | undefined} */ (err)?.stack || String(err);
  const message = /** @type {Error | undefined} */ (err)?.message || String(err);
  const logPath = logger.getLogPath();
  const logLine = logPath ? `Details are in the log file:\n${logPath}` : "The log file could not be opened.";
  logger.error("startup failed:", err);
  if (coreStarted && !isSmokeTest) {
    try {
      notifier.show({ title: "Earheart: startup incomplete", body: `${message}\n${logLine}` }, { critical: true });
    } finally {
      // The app stays up, so `earheart --toggle` (the Wayland hotkey
      // fallback) and the other launch flags must keep working.
      answerSecondInstances();
    }
    return;
  }
  try {
    hotkeys.unregisterAll();
    engines.stop();
    ducking.close();
  } catch (cleanupErr) {
    logger.warn("cleanup after failed startup:", cleanupErr);
  }
  if (isSmokeTest) {
    // CI has nobody to dismiss a dialog; the exit code fails the job.
    console.error(`[earheart] startup failed: ${detail}`);
  } else {
    try {
      dialog.showErrorBox(
        "Earheart could not start",
        `${message}\n\n${logLine}\n\nEarheart will now quit. Try launching it again, and report the problem if it keeps happening.`
      );
    } catch (boxErr) {
      console.error(`[earheart] startup failed: ${detail}`, boxErr);
    }
  }
  // exit, not quit: before-quit and will-quit assume a finished startup.
  app.exit(1);
}

function main() {
  app
    .whenReady()
    .then(async () => {
      // Open the log file and start capturing uncaught errors before anything
      // else can fail.
      logger.init();
      engineChildGone.install(app, logger);

      // Check before anything can write the settings file: no file yet means
      // this is a fresh install and the user gets the setup wizard.
      const firstRun = settings.isFirstRun();
      // Decrypt the saved API keys (async-only safeStorage) before anything
      // reads a key or saves; settings.get() and save() are synchronous after.
      await settings.init();
      const cfg = settings.get();
      // A login launch: --hidden on Windows and Linux, the login item's own
      // flag on macOS (main/autostart.js).
      const hidden = startHidden || autostart.wasOpenedAtLogin();
      // Custom models resolve from here on, for every caller, and follow every
      // later save (engines/catalog.js).
      bindCustomModels(settings);

      // Refresh the login item's launch command (a moved AppImage) while it is
      // on both here and in the OS. A login item the user turned off in the OS
      // stays off until a Settings save or a change in setup (main/autostart.js).
      try {
        autostart.reconcile(cfg.startOnBoot);
      } catch (err) {
        logger.warn(`could not apply start-on-boot: ${/** @type {Error} */ (err).message}`);
      }

      // The renderer asks for microphone and clipboard access; grant those to
      // the app's own pages and nothing else (main/window-guard.js).
      installPermissionHandler(session.defaultSession);
      disableSpellchecker(session.defaultSession);
      // No Reload or DevTools in a release (window-guard.js appMenuTemplate);
      // development keeps Electron's default menu.
      if (app.isPackaged) Menu.setApplicationMenu(Menu.buildFromTemplate(appMenuTemplate(process.platform)));

      // The palette before the first window, so nothing paints in the wrong one.
      appearance.init();
      // The UI language, resolved from the saved choice and the OS language
      // list, before anything app-authored (tray, titles, notices) is shown.
      i18n.bind({
        settings,
        systemLanguages: () => i18n.systemLanguagesOf(app),
      });
      windows.init();
      pipeline.init({ isDownloading: ipc.isDownloading });
      commands.init({ pipeline });
      usage.init();
      // The phase, for the Stream Deck plugin (main/status-file.js).
      statusFile.init();
      statusFile.set(/** @type {import("./status-file").Phase} */ (pipeline.getState()));
      // The discard hotkey is held only while there is a dictation to discard
      // (recording or processing); idle, the combination is the user's again.
      pipeline.onStateChange(
        /** @param {string} state */ (state) => {
          hotkeys.armDiscard(state !== "idle");
          syncEnterToStop();
          // A pending first tap or settle check belongs to the state it saw.
          doubleTap.reset();
          statusFile.set(/** @type {import("./status-file").Phase} */ (state));
        }
      );
      // Lower other apps' playback while the microphone is capturing (opt-in);
      // settles a lowering a crash left behind first.
      ducking.init();
      // Which inputs are Bluetooth/virtual (#339), cached; never blocks a take.
      micProbe.init(ipcMain);
      pipeline.onCaptureChange(
        /** @param {boolean} live */ (live) => {
          ducking.setCapturing("dictation", live);
          capturing = live;
          syncEnterToStop();
        }
      );
      ipc.init({
        onCleanupDownloaded: pipeline.onCleanupDownloaded,
        onHistoryCleared: () => pipeline.clearUndelivered(),
        onHistoryEntryDeleted: /** @param {string} id */ (id) => pipeline.clearUndelivered(id),
        retranscribe: /** @param {string} id */ (id) => pipeline.retranscribe(id),
        applyHotkeys,
        canCorrect: () => pipeline.getState() === "idle",
        canCopy: () => pipeline.getState() !== "processing",
        canUnloadModels: () => pipeline.getState() === "idle",
        // A binding another app took during capture is re-applied from the
        // saved settings, so the status Settings shows names the failure.
        suspendHotkeys: /** @param {boolean} on */ (on) => {
          if (hotkeys.suspend(on).length) applyHotkeys(settings.get());
          commands.suspend(on);
        },
        getCommandCapabilities: commands.capabilities,
        // The tray rebuilds itself on every settings save (main/ipc/settings.js).
        getHotkeyStatus: () =>
          lastHotkeyStatus ? { ...lastHotkeyStatus, commandsHotkey: commands.getHotkeyStatus() } : lastHotkeyStatus,
      });
      // Main's reactions to a settings change, from every writer (the forms,
      // the tray, the updater, an overlay drag, the model and correction
      // handlers): settings.save() emits, so none can skip them. Each is cheap
      // or keyed on the slice it depends on, since bookkeeping saves land here
      // too.
      settings.onChanged(
        /** @param {{ previous: IpcSettings, current: IpcSettings }} change */ ({ previous, current }) => {
          const changed = /** @param {(cfg: IpcSettings) => unknown} pick */ (pick) =>
            JSON.stringify(pick(previous)) !== JSON.stringify(pick(current));
          pipeline.onSettingsChanged();
          doubleTap.reset();
          // Only a change to the update preferences re-arms the update timers: the
          // updater's own bookkeeping saves must not restart its schedule.
          if (changed((cfg) => [cfg.updates?.autoCheck, cfg.updates?.remind])) updates.onSettingsChanged();
          // New limits apply (#343), and History redraws so a recording they
          // removed (even one playing) leaves the page. A lowered limit waits a
          // little before it deletes anything (recordings.js LIMIT_SETTLE_MS).
          if (changed((cfg) => [cfg.recordings, cfg.history]) && recordings.prune(current, previous).length) {
            windows.sendToSettings("history:changed", { updated: true });
          }
          ducking.refresh();
          // The command hotkey binds first, and Enter-to-stop re-syncs against
          // the key it holds now. A command key of Enter must find Enter free: a
          // take's grab would make its registration fail, so it is released here
          // and the re-sync then yields to the command key (main/hotkeys armEnter).
          if (hotkeys.sameAccelerator(current.commands?.hotkey, "Enter")) hotkeys.armEnter(false);
          commands.applyHotkey(current.commands?.hotkey);
          syncEnterToStop();
        }
      );
      // Kept recordings (#343) past their limits, or whose History entry is
      // gone, are deleted now and hourly — whether or not keeping is still on.
      recordings.startPruning(settings.get, () => windows.sendToSettings("history:changed", { updated: true }));
      windows.createOverlay({
        onOverlayRendererGone: pipeline.onOverlayRendererGone,
        // The renderer kept dying and the overlay stopped reloading it (audit
        // L4): say so, with where the details are.
        onOverlayCrashLoop: () => {
          const logPath = logger.getLogPath();
          notifier.show({
            title: i18n.t("pipeline.overlayCrashLoop.title"),
            body: logPath
              ? i18n.t("pipeline.overlayCrashLoop.body", { path: logPath })
              : i18n.t("pipeline.overlayCrashLoop.bodyNoLog"),
          });
        },
      });
      // macOS: after sleep or unlock, replace the stale overlay window so its
      // card shows again (#353): shortly after an idle wake, else shortly
      // after the dictation in progress ends. No window call at the wake
      // itself; no-op elsewhere.
      wake.init({
        powerMonitor,
        isBusy: () => pipeline.getState() !== "idle",
        rejoin: windows.replaceOverlayAfterWake,
      });
      tray.init(app, pipeline);
      palette = require("./palette").createPalette({
        windows,
        pipeline,
        history,
        settings,
        actions: {
          notice: (body) => commandsNotifier.show({ title: i18n.t("commands.unavailable.title"), body }),
          lastTranscript: tray.lastTranscript,
          copyLast: tray.copyLast,
          correctLast: openLastCorrection,
          checkUpdates: () => updates.check({ manual: true }),
          openLog: ipc.openLog,
        },
      });
      palette.install(ipcMain);
      pipeline.setPaletteGuard(palette.dismissForDictation);
      tray.setOpenCommands(palette.open);
      // macOS: an update leaves auto-paste's permission grants stale; repair
      // them before the first dictation rather than during it.
      if (
        deliver.shouldRepairAtStartup({
          smokeTest: isSmokeTest,
          firstRun,
          hidden,
          mode: cfg.output.mode,
        })
      ) {
        deliver.repairPastePermissions().catch((err) => logger.warn("permission repair failed:", err));
      }
      if (!isSmokeTest) {
        // Updates are optional; the hotkeys below are not. A throw here must
        // never leave the app running with no way to dictate.
        try {
          updates.init({
            onStateChange: () => tray.refresh(),
            // Ask about an uncopied correction before the installer starts, not
            // in before-quit, which could only cancel after it is running. A
            // confirmed editor closes at once, so quitting cannot ask again.
            confirmInstall: () => {
              if (!windows.confirmCorrectionClose()) return false;
              windows.closeCorrection();
              // A Settings change still to apply goes first: the page sends it,
              // the window closes, and the install starts again.
              return windows.requestSettingsClose({ onClosed: () => updates.installNow() });
            },
            // Asked again right before the installer or swap script starts,
            // after the verify (and on macOS the extraction): a correction
            // edited since keeps its draft and the update goes back to
            // "ready". Settings needs no second ask: before-quit holds the
            // quit for it only briefly (SETTINGS_ANSWER_MS), never cancels it.
            confirmHandoff: () => {
              if (!windows.confirmCorrectionClose()) return false;
              windows.closeCorrection();
              return true;
            },
          });
        } catch (err) {
          logger.warn(`update check setup failed: ${/** @type {Error} */ (err).message}`);
        }
      }

      const hotkeyResults = applyHotkeys(cfg);
      coreStarted = true;
      if (!hotkeyResults.hotkey.ok) {
        logger.warn(hotkeyResults.hotkey.error);
      }
      if (!hotkeyResults.pauseHotkey.ok) {
        logger.warn(hotkeyResults.pauseHotkey.error);
      }
      if (!hotkeyResults.discardHotkey.ok) {
        logger.warn(hotkeyResults.discardHotkey.error);
      }

      if (hotkeyResults.paletteHotkey && !hotkeyResults.paletteHotkey.ok)
        logger.warn(hotkeyResults.paletteHotkey.error);

      if (hotkeyResults.correctHotkey && !hotkeyResults.correctHotkey.ok) {
        logger.warn(hotkeyResults.correctHotkey.error);
      }

      // Selected built-in models missing from disk (a skipped or interrupted
      // download, a deleted models folder) download now, speech first, through
      // the same registry Settings shows and cancels (setup-notices.js).
      const sttReadiness = engines.getSttReadiness(cfg.stt);
      const downloadPlan = startupDownloads({
        smokeTest: isSmokeTest,
        firstRun,
        sttReadiness,
        cleanupReadiness: engines.getCleanupReadiness(cfg.cleanup),
      });
      // A returning user lands straight in the tray with a "ready" notice — or,
      // when the record hotkey didn't register or the speech model isn't
      // downloaded, a notice (or Settings) saying what to fix, so they find out
      // before they speak. --hidden (autostart at login) stays silent when
      // healthy. See announceStartup for the full order.
      announceStartup({
        cfg,
        hidden,
        smokeTest: isSmokeTest,
        firstRun,
        hotkeyStatus: hotkeyResults,
        sttReadiness,
        sttDownloading: downloadPlan.some((item) => item.kind === "stt"),
        openWizard: () => windows.openWizard(),
        openSettings: () => windows.openSettings(),
        notify: notifier.show,
      });
      if (downloadPlan.length) {
        runStartupDownloads({
          plan: downloadPlan,
          download: ipc.startDownload,
          isSelected: ({ kind, modelId }) => {
            const selected = settings.get()[kind];
            return (
              selected?.engine === "builtin" &&
              selected.builtin?.model === modelId &&
              (kind !== "cleanup" || selected.enabled)
            );
          },
          notify: notifier.show,
          logger,
          hotkey: cfg.hotkey,
          hotkeyOk: hotkeyResults.hotkey.ok,
        });
      }
      if (!isSmokeTest && !firstRun && startStats) windows.openSettings({ section: "usage" });
      if (!isSmokeTest && !firstRun && startPalette) palette.open();
      // A settings file that couldn't be used was moved aside and the app
      // started from defaults: say so, and where the old file is, rather than
      // let the user find their settings silently gone.
      const settingsProblem = settings.takeLoadProblem?.();
      if (settingsProblem && !isSmokeTest) {
        notifier.show(
          {
            title: i18n.t("notice.settingsReset.title"),
            body: settingsProblem.backup
              ? i18n.t("notice.settingsReset.body", { path: settingsProblem.backup })
              : i18n.t("notice.settingsReset.kept"),
          },
          { critical: true }
        );
      }
      // A new default cleanup prompt is announced once (setup-notices.js).
      if (!isSmokeTest && !firstRun) {
        announcePromptOffer({
          cfg,
          offer: settings.cleanupPromptOffer(cfg),
          notify: promptNotifier.show,
          record: (id) => {
            try {
              const now = settings.get();
              settings.save({ ...now, cleanup: { ...now.cleanup, promptOfferNotified: id } });
            } catch (err) {
              logger.warn(`could not record the prompt notice: ${/** @type {Error} */ (err).message}`);
            }
          },
        });
      }

      answerSecondInstances();

      if (isSmokeTest) {
        // CI/dev sanity check: boot everything, then exit cleanly.
        setTimeout(async () => {
          // --engine-check: also load both native addons in an engine worker of
          // *this* process. Release CI runs it on the signed bundle, where the
          // hardened runtime's library validation decides whether they load —
          // something scripts/engine-smoke.js under the dev Electron can't see.
          if (process.argv.includes("--engine-check")) {
            const host = createHost({ serviceName: "earheart-engine-check" });
            try {
              const engines = await host.request("loadcheck", {}, { timeoutMs: LOADCHECK_TIMEOUT_MS });
              if (engines?.stt !== true || engines?.cleanup !== true) {
                throw new Error(`native addon load failed: ${JSON.stringify(engines)}`);
              }
              console.log("[earheart] engine check OK (stt + cleanup)");
            } catch (err) {
              console.error("[earheart] engine check failed:", /** @type {Error | undefined} */ (err)?.message ?? err);
              host.stop();
              app.exit(1);
              return;
            }
            host.stop();
          }
          console.log("[earheart] smoke test OK");
          app.quit();
        }, 1500);
      }
    })
    .catch(onStartupFailure);

  // Tray app: stay alive when all windows are closed.
  app.on("window-all-closed", () => {});

  // The overlay is closable: false, which blocks app.quit() (it waits for
  // every window to close and the overlay refuses; electron#5891). Destroy
  // it first so quitting from the tray actually exits.
  app.on("before-quit", (event) => {
    // Once an update installer or swap script is running, nothing may cancel
    // the quit (it would race the live app, or leave macOS at "installing"):
    // the correction draft was asked about right before the hand-off, so the
    // editor closes without asking again.
    if (updates.installHandedOff()) windows.discardCorrection();
    else if (!windows.confirmCorrectionClose()) {
      event.preventDefault();
      return;
    }
    // A Settings change still to apply: hold the quit (before the overlay
    // goes) while the page sends it; it quits again once the window closed.
    if (!windows.requestSettingsClose({ onClosed: () => app.quit() })) {
      event.preventDefault();
      return;
    }
    palette?.close();
    windows.destroyOverlay();
    // Put lowered output back before exiting (bounded, best effort; a marker
    // covers the rest on the next launch), and the user's clipboard if a
    // paste's restore is still due (or the transcript stays on it; on X11
    // without a clipboard manager the clipboard goes with the process). Then
    // quit again: both report nothing pending on the second pass.
    const waits = [];
    if (ducking.holding()) waits.push(ducking.shutdown(2000));
    if (deliver.restorePending()) {
      waits.push(Promise.race([deliver.settlePendingRestore(), new Promise((resolve) => setTimeout(resolve, 1000))]));
    }
    if (waits.length) {
      event.preventDefault();
      Promise.allSettled(waits).finally(() => app.quit());
    }
  });

  app.on("will-quit", () => {
    hotkeys.unregisterAll();
    doubleTap.dispose();
    engines.stop();
    updates.dispose();
    ducking.close();
    statusFile.dispose();
  });
}

// Last, so every module-level binding above (doubleTap, the notifiers) is
// initialized before startup can reach it.
if (debugSwitch) {
  // Exiting (top of file): nothing to wire.
} else if (!gotLock) {
  app.exit(0);
} else {
  app.on("second-instance", (_event, argv) => {
    if (started) onSecondInstance(argv);
    else pendingLaunch = argv;
  });
  main();
}
