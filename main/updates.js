// In-app updater: checks the GitHub release feed, downloads the new build,
// verifies its checksum and installs it — per platform:
//
//   Windows (NSIS install)  run the new setup silently and relaunch
//   macOS (.app bundle)     check the new bundle carries Earheart's Developer
//                           ID signature (or abort), swap the bundle via a
//                           detached script, strip the com.apple.quarantine
//                           attribute (releases are notarized, so this only
//                           spares a first-open dialog), relaunch
//   Linux (AppImage)        replace the AppImage in place and relaunch
//
// Portable/deb/translocated installs can't be updated in place; those get a
// "download it yourself" path to the releases page instead.
//
// Downloads stage in a private userData/updates (0700, replaced if anything
// else is found there), never the shared temp dir, and are re-verified
// against the feed's sha512 right before install — another local user must
// not be able to swap in their own binary (#186).
//
// electron-updater is deliberately not used: it would be a third runtime
// dependency, and its macOS half could not update the self-signed releases
// that came before Developer ID signing. The feed it would read (latest*.yml,
// published by CI with every release) is consumed directly instead — see
// services/update-feed.js.
//
// In dev (unpackaged), set EARHEART_UPDATE_FEED to a directory URL (https://,
// http://localhost or file://) that contains latest*.yml + assets to test the
// check and download against a local build; the install step is a dry-run
// log. Packaged builds ignore it and always read the release feed.

const { app, Notification, shell } = require("electron");
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { fileURLToPath } = require("node:url");
const { spawn } = require("node:child_process");
const { pipeline: streamPipeline } = require("node:stream/promises");
const { Readable, Transform } = require("node:stream");

const feed = require("./services/update-feed");
const { trayOrMenuBar } = require("./util/tray-place");
const { t } = require("./i18n");
const { codedText } = require("./error-text");
const { fetchUpdateText } = require("./services/update-fetch");
const { httpFetch } = require("./util/http-fetch");
const guard = require("./util/download-guard");
const releaseNotes = require("./services/release-notes");
const settings = require("./settings");
const windows = require("./windows");
const dictation = require("./pipeline");
const logger = require("./util/logger");
const { createNotifier } = require("./setup-notices");
const { verifyMacSignature } = require("./util/mac-signature");
const { execFileAsync } = require("./util/exec-file");

const CHECK_DELAY_MS = 10_000;
// Automatic checks run at most once a week. The time of the last successful
// check is saved (updates.lastCheckedAt), so a relaunch inside the week
// doesn't check again. The timer only asks whether a check is due: it runs
// every few hours, so a week that passes while the machine sleeps is caught
// soon after it wakes.
const CHECK_EVERY_MS = 7 * 24 * 60 * 60 * 1000;
const DUE_POLL_MS = 6 * 60 * 60 * 1000;
// The "what's new" card after an update lands: shown a beat after launch, once
// the app has settled and the tray icon is up, so it reads as Earheart
// introducing itself rather than something that beat the app to the screen.
const WHATSNEW_DELAY_MS = 4_000;

/** @typedef {{ path: string, version: string, sha512: string, size: number }} UpdateInfo parsed latest*.yml entry */
/** @typedef {IpcUpdateState["notes"]} ReleaseNotes */
/** @typedef {{ lastSeenVersion?: string, remind?: boolean, skippedVersion?: string, lastCheckedAt?: number }} UpdateBookkeeping */
/**
 * @typedef {object} InitCallbacks
 * @property {(state: IpcUpdateState) => void} [onStateChange]
 * @property {() => boolean} [confirmInstall]
 * @property {() => boolean} [confirmHandoff]
 */

/** @type {IpcUpdateState} */
let state = {
  status: "idle", // idle | checking | available | downloading | ready | installing | error
  current: "",
  latest: null,
  progress: null, // { received, total, fraction } while downloading
  error: null,
  method: "none", // install | open-releases | none
  hint: null,
  // What the user would get by updating: one entry per version between theirs
  // and `latest`, newest first — [{ version, date, items: [string] }]. Empty
  // when there's no update, or when the notes couldn't be fetched (they're a
  // nicety; a missing release-notes.json never blocks an update).
  notes: [],
};

let installKind = "dev";
/** @type {((state: IpcUpdateState) => void) | null} */
let onStateChange = null;
// Asked once before an install starts anything it can't take back (the
// installer, the quit): false keeps the update at "ready". main.js wires it
// to the correction editor's unsaved-draft prompt.
let confirmInstall = () => true;
// Asked again right before the hand-off (the installer or swap script about to
// start), after the re-verify and, on macOS, minutes of extraction and the
// signature check: a correction edited meanwhile gets its say while the update
// can still go back to "ready". main.js wires it to the same prompt.
let confirmHandoff = () => true;
// Set once the installer or swap script is running and the quit is on its
// way: from then on no window may cancel the quit (installHandedOff()).
let handedOff = false;
/** @type {NodeJS.Timeout | null} */
let startupTimer = null;
/** @type {NodeJS.Timeout | null} */
let intervalTimer = null;
/** @type {AbortController | null} */
let downloadController = null;
/** @type {string | null} */
let notifiedVersion = null;
/** @type {UpdateInfo | null} */
let pendingInfo = null; // parsed feed entry for `latest`
// The verified asset waiting to be installed, and the sha512 it was verified
// against: installNow re-checks it, since the user may click restart hours later.
/** @type {{ path: string, sha512: string } | null} */
let staged = null; // { path, sha512 }

// The overlay update prompt: a banner on the always-on-top card (an OS toast
// alone proved far too easy to miss). `promptShowing` means the banner is up
// and the overlay is pinned open for it; `promptPending` means it's queued —
// an update found mid-dictation waits and attaches under the result card once
// the text has landed, so the prompt never interrupts someone mid-sentence.
// `promptSolo` means the card came up for the prompt alone (no dictation
// behind it), so the renderer hides its recording controls.
let promptShowing = false;
let promptPending = false;
let promptSolo = false;
// Which of the two things the banner is saying: "update" (there's a newer
// version — the state machine above drives it) or "whatsnew" (this app just
// updated itself; here's what changed). They share the card, the pinning and
// the never-over-a-dictation rule; only the text and the buttons differ.
let promptKind = "update";
// Notes for the version we're now running, when this launch is the first after
// an update. Read from the CHANGELOG.md inside our own bundle, so the card
// works with no network at all.
/** @type {ReleaseNotes} */
let whatsNew = [];
/** @type {NodeJS.Timeout | null} */
let whatsNewTimer = null;
// The version the banner has already had its say about this run: dismissing it
// (or starting another dictation) must not make it pop back on the next poll.
/** @type {string | null} */
let promptedVersion = null;
let remindWasOn = true;

// The feed to read, after resolveFeedBase's gate on EARHEART_UPDATE_FEED
// (dev builds only; https, loopback http or file). Read on each use, like the
// environment variable it replaces; an ignored override is logged once.
/** @type {string | null} */
let loggedIgnoredFeed = null;
function feedSource() {
  const source = feed.resolveFeedBase({ env: process.env, isPackaged: app.isPackaged });
  if (source.ignored && source.ignored !== loggedIgnoredFeed) {
    loggedIgnoredFeed = source.ignored;
    logger.warn(source.ignored);
  }
  return source;
}
const feedBase = () => feedSource().base;
const feedOverridden = () => feedSource().overridden;

// Save update bookkeeping onto fresh settings (never an older snapshot), so
// a write here can't roll back what another writer saved meanwhile.
/** @param {UpdateBookkeeping} fields */
function saveUpdates(fields) {
  const cfg = settings.get();
  settings.save({ ...cfg, updates: { ...cfg.updates, ...fields } });
}

/** @param {Partial<IpcUpdateState>} patch */
function setState(patch) {
  state = { ...state, ...patch };
  try {
    windows.broadcast("updates:state", state);
  } catch {
    /* windows may be gone during quit */
  }
  if (onStateChange) onStateChange(state);
  // Keep a showing banner in step with the state machine: it narrates the
  // download, the "restart to finish" hold and any failure. Only "idle" (the
  // update went away — skipped, or no longer newer) takes it down; "checking"
  // deliberately doesn't, so a background poll can't blank the banner the user
  // is reading.
  if (promptShowing && promptKind === "update") {
    if (state.status === "idle") hidePrompt();
    else sendPrompt();
  }
}

function getState() {
  return { ...state };
}

/** @type {Record<string, string>} */
const HINTS = {
  "mac-translocated":
    "macOS is running Earheart from a temporary location. Move Earheart.app to " +
    "/Applications and open it once from there (approve it under Privacy & " +
    "Security if macOS asks) — after that, in-app updates handle it automatically.",
  "win-portable": "This is the portable build — download the new version from the releases page.",
  "linux-pkg": "Earheart was installed as a package — download the new .deb from the releases page.",
};

/** @param {InitCallbacks} [callbacks] */
function init(callbacks = {}) {
  onStateChange = callbacks.onStateChange || null;
  confirmInstall = callbacks.confirmInstall || (() => true);
  confirmHandoff = callbacks.confirmHandoff || (() => true);
  installKind = feed.detectInstallKind({
    platform: process.platform,
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    env: process.env,
  });
  const canInstall = ["nsis", "mac-app", "appimage", "dev"].includes(installKind);
  setState({
    current: app.getVersion(),
    method: canInstall ? "install" : "open-releases",
    hint: HINTS[installKind] || null,
  });

  sweepLeftovers().catch((err) => logger.warn(`update sweep failed: ${/** @type {Error} */ (err).message}`));

  remindWasOn = settings.get().updates.remind !== false;

  // A prompt deferred because the user was mid-dictation surfaces once the
  // pipeline returns to idle — on the result card they're already looking at.
  dictation.onStateChange(onDictationState);

  armWhatsNew();

  // In dev only run automatic checks when a test feed is set, so `npm start`
  // stays network-free by default.
  if (installKind === "dev" && !feedOverridden()) return;
  armTimers();
}

// --- "what's new", after the update has landed ----------------------------

/** The changelog packaged with this build (works inside the asar). */
function localNotes() {
  try {
    return releaseNotes.displayEntries(
      releaseNotes.parseChangelog(fs.readFileSync(path.join(app.getAppPath(), "CHANGELOG.md"), "utf8"))
    );
  } catch (err) {
    logger.info(`no packaged changelog to read: ${/** @type {Error} */ (err).message}`);
    return [];
  }
}

/**
 * First launch on a new version: work out what changed since the version that
 * ran last, and queue the card. The version we're running is recorded either
 * way, so this happens once per update and never again — and a fresh install
 * (nothing recorded yet) gets nothing, because "what's new" means nothing to
 * someone who has never seen the old one.
 */
function armWhatsNew() {
  // Never be the thing that creates the settings file: its absence is what
  // main.js reads as "fresh install, show the wizard", and writing one here
  // would send someone who quit mid-wizard straight past it next launch. A
  // fresh install has no previous version to compare against anyway — the
  // wizard's own save starts the record.
  if (settings.isFirstRun()) return;

  const cfg = settings.get();
  const seen = cfg.updates.lastSeenVersion || "";
  const current = state.current;
  if (seen !== current) {
    // Bookkeeping only: if it can't be written (EACCES, ENOSPC, EPERM), the
    // card may show again next launch — far better than init() throwing here
    // and main.js never reaching the hotkey registration.
    try {
      saveUpdates({ lastSeenVersion: current });
    } catch (err) {
      logger.warn(`could not record the last-seen version: ${/** @type {Error} */ (err).message}`);
    }
  }
  if (!seen || feed.compareVersions(current, seen) <= 0) return;
  // "Don't remind me" is a request to stop being interrupted about versions;
  // this is one of those interruptions. Nothing is lost — the same notes are
  // in the release on GitHub.
  if (cfg.updates.remind === false) return;

  whatsNew = releaseNotes.notesBetween(localNotes(), seen, current);
  if (!whatsNew.length) return;
  logger.info(`updated ${seen} → ${current}; ${whatsNew.length} version(s) of notes to show`);
  whatsNewTimer = setTimeout(() => {
    whatsNewTimer = null;
    // An update prompt has the better claim on the card; this one has waited
    // this long and its moment has passed.
    if (promptShowing || promptPending) return;
    raisePrompt("whatsnew");
  }, WHATSNEW_DELAY_MS);
}

function armTimers() {
  disarmTimers();
  if (settings.get().updates.autoCheck === false) return;
  startupTimer = setTimeout(checkIfDue, CHECK_DELAY_MS);
  intervalTimer = setInterval(checkIfDue, DUE_POLL_MS);
}

// When a check last reached the feed in this run. Kept beside the saved
// updates.lastCheckedAt so a settings file that can't be written still gets
// weekly checks for as long as the app runs, not one every poll.
let checkedThisRun = 0;

// An automatic check, when a week has passed since the last one that reached
// the feed. A stamp from the future (a clock set back) counts as due.
function checkIfDue() {
  // This run's own check is the freshest answer; before it, the saved one.
  const last = checkedThisRun || settings.get().updates.lastCheckedAt;
  const elapsed = Date.now() - last;
  if (elapsed >= 0 && elapsed < CHECK_EVERY_MS) return;
  check().catch(() => {});
}

function disarmTimers() {
  if (startupTimer) clearTimeout(startupTimer);
  if (intervalTimer) clearInterval(intervalTimer);
  startupTimer = intervalTimer = null;
}

function onSettingsChanged() {
  // Turning reminders back on re-arms the prompt for the version the user
  // silenced, so the next check can surface it again.
  const remindOn = settings.get().updates.remind !== false;
  if (remindOn && !remindWasOn) promptedVersion = null;
  remindWasOn = remindOn;
  if (installKind === "dev" && !feedOverridden()) return;
  armTimers();
}

function dispose() {
  disarmTimers();
  if (whatsNewTimer) clearTimeout(whatsNewTimer);
  whatsNewTimer = null;
  if (downloadController) downloadController.abort();
}

async function check({ manual = false } = {}) {
  // "ready" is also off-limits: a background poll must not clobber an update
  // that's downloaded and waiting for the user to restart.
  if (["checking", "downloading", "ready", "installing"].includes(state.status)) return;
  setState({ status: "checking", error: null });
  try {
    const url = `${feedBase().replace(/\/$/, "")}/${feed.feedFileFor(process.platform, process.arch)}`;
    const info = feed.parseLatestYml(await fetchUpdateText(url), { platform: process.platform, arch: process.arch });
    // Stamped only once the feed answered: a failed check (offline at launch)
    // must not hold off the next one for a week. Bookkeeping only: if it can't
    // be written, checkedThisRun still holds off this run's next check, and
    // this check goes on.
    checkedThisRun = Date.now();
    try {
      saveUpdates({ lastCheckedAt: checkedThisRun });
    } catch (err) {
      logger.warn(`could not record the update check time: ${/** @type {Error} */ (err).message}`);
    }
    if (feed.compareVersions(info.version, state.current) <= 0) {
      pendingInfo = null;
      setState({ status: "idle", latest: null, progress: null, notes: [] });
      return;
    }
    if (macosTooOld()) {
      refuseForOldMacos(info.version, manual);
      return;
    }
    const skipped = settings.get().updates.skippedVersion;
    if (!manual && skipped && feed.compareVersions(info.version, skipped) === 0) {
      logger.info(`update ${info.version} available but skipped by user`);
      pendingInfo = null;
      setState({ status: "idle", latest: null, notes: [] });
      return;
    }
    pendingInfo = info;
    // Fetched before the state lands so the prompt and Settings can say what
    // the new version actually brings the first time they paint it, rather
    // than growing a list a moment later.
    const notes = await fetchNotes(info.version);
    setState({ status: "available", latest: info.version, error: null, notes });
    // A manual check is answered where it was asked (Settings shows the update
    // inline) — no toast, and no card popping up over the window the user is
    // already looking at.
    if (manual) return;
    if (notifiedVersion !== info.version) {
      notifiedVersion = info.version;
      notifyAvailable(info.version);
    }
    maybePrompt();
  } catch (err) {
    logger.warn(`update check failed: ${/** @type {Error} */ (err).message}`);
    pendingInfo = null;
    // Don't alarm the user over a failed background poll; surface errors only
    // for a check they asked for.
    if (manual) setState({ status: "error", error: /** @type {Error} */ (err).message });
    else setState({ status: "idle" });
  }
}

// Electron's own reading of the OS version ("12.7.4" on macOS); empty under
// plain Node, where nothing is gated.
const systemVersion = () => (typeof process.getSystemVersion === "function" ? process.getSystemVersion() : "");

const macosTooOld = () => feed.macosTooOld({ platform: process.platform, systemVersion: systemVersion() });

// The version the too-old-macOS notice has already been shown for this run.
/** @type {string | null} */
let osNoticeVersion = null;

/**
 * The build on offer won't open on this Mac (its Info.plist sets a newer
 * LSMinimumSystemVersion), so it is never offered, downloaded or installed:
 * the app the user has keeps working. Said once per version — a toast for a
 * background check, Settings' status line for a manual one.
 *
 * @param {string} version
 * @param {boolean} manual
 */
function refuseForOldMacos(version, manual) {
  const min = feed.MIN_MACOS.replace(/\.0$/, "");
  const message =
    `Earheart ${version} needs macOS ${min} or later; this Mac runs macOS ${systemVersion()}. ` +
    `Earheart ${state.current} keeps working — update macOS to get newer versions.`;
  logger.info(`update ${version} not offered: ${message}`);
  pendingInfo = null;
  if (manual) {
    setState({ status: "error", latest: null, progress: null, notes: [], error: message });
    return;
  }
  setState({ status: "idle", latest: null, progress: null, notes: [] });
  if (osNoticeVersion === version || settings.get().updates.remind === false) return;
  osNoticeVersion = version;
  try {
    updateNotifier.show({ title: `This update needs macOS ${min} or later`, body: message });
  } catch (err) {
    logger.warn(`update notification failed: ${/** @type {Error} */ (err).message}`);
  }
}

/**
 * What the user would get by updating: every version between theirs and the
 * one on offer, from the release-notes.json CI publishes next to latest*.yml.
 * Optional by design — a feed without it (or an unreachable one) just means no
 * notes, never a failed check.
 *
 * @param {string} latest
 * @returns {Promise<ReleaseNotes>}
 */
async function fetchNotes(latest) {
  try {
    const url = `${feedBase().replace(/\/$/, "")}/release-notes.json`;
    const entries = releaseNotes.parseFeed(await fetchUpdateText(url));
    return releaseNotes.notesBetween(entries, state.current, latest);
  } catch (err) {
    logger.info(`no release notes for ${latest}: ${/** @type {Error} */ (err).message}`);
    return [];
  }
}

// Keeps each shown update notice referenced so its click (open Settings) still
// works after a wait. No notification service means no notice: the tray menu
// and Settings carry the update too.
const updateNotifier = createNotifier({
  Notification,
  openSettings: () => windows.openSettings(),
  logger,
  settingsWhenUnsupported: false,
});

/** @param {string} version */
function notifyAvailable(version) {
  if (settings.get().updates.remind === false) return;
  try {
    // Lead with what the version actually brings when we know it — "there's an
    // update" is a chore, "this is what you get" is news. The where-to-update
    // line stays as the fallback (and lives on the prompt and in Settings).
    const headline = state.notes[0]?.items[0];
    updateNotifier.show({
      title: `Earheart ${version} is available`,
      body:
        headline ||
        (state.method === "install"
          ? t(trayOrMenuBar({ tray: "updates.available.installBody", menuBar: "updates.available.installBodyMac" }))
          : "Download it from the releases page (see Settings → System)."),
    });
  } catch (err) {
    logger.warn(`update notification failed: ${/** @type {Error} */ (err).message}`);
  }
}

// --- the overlay prompt ---------------------------------------------------

// The card has room for a few lines, not a changelog: the top few bullets, and
// a count of what didn't fit (Settings has the rest).
const PROMPT_NOTES = 3;

function sendPrompt() {
  const notes = summarizeFor(promptKind);
  windows.sendToOverlay("updates:prompt", {
    kind: promptKind,
    version: (promptKind === "whatsnew" ? state.current : state.latest) || "",
    current: state.current,
    status: state.status,
    method: state.method,
    progress: state.progress,
    error: state.error,
    solo: promptSolo,
    notes: notes.items,
    notesMore: notes.more,
  });
}

/** @param {string} kind "update" | "whatsnew" */
function summarizeFor(kind) {
  return releaseNotes.summarize(kind === "whatsnew" ? whatsNew : state.notes, PROMPT_NOTES);
}

/** Put the banner up now, or queue it if the user is mid-dictation. */
function maybePrompt() {
  if (state.status !== "available" || !state.latest) return;
  if (settings.get().updates.remind === false) return;
  if (promptedVersion === state.latest) return;
  promptedVersion = state.latest;
  raisePrompt("update");
}

/**
 * Raise a banner of either kind, or queue it if the user is mid-dictation.
 *
 * @param {string} kind "update" | "whatsnew"
 */
function raisePrompt(kind) {
  // An update supersedes a what's-new card that's still up: one is news about
  // the version they're running, the other is a decision to make.
  if (promptShowing && promptKind !== kind) hidePrompt();
  promptKind = kind;
  if (dictation.getState() !== "idle") {
    // Mid-dictation: the card belongs to the words being spoken. Wait for the
    // text to land and attach the prompt to the result they're already reading.
    promptPending = true;
    return;
  }
  showPrompt();
}

function showPrompt() {
  promptPending = false;
  promptShowing = true;
  // Solo when nothing else is on the card: the overlay comes up for the prompt
  // alone (this is what the user sees shortly after launch). Otherwise it
  // attaches under a dictation that has just finished.
  promptSolo = !windows.isOverlayVisible();
  // Pin first: the pipeline's post-dictation auto-hide is already ticking, and
  // it must not fade the card out from under the banner.
  windows.setOverlayPinned(true);
  if (promptSolo) windows.showOverlay();
  sendPrompt();
}

function hidePrompt() {
  promptPending = false;
  if (!promptShowing) return;
  promptShowing = false;
  promptSolo = false;
  windows.sendToOverlay("updates:prompt", null);
  windows.setOverlayPinned(false);
  // The card only existed for the prompt (or its dictation is long finished and
  // its auto-hide fired while we held it open), so take it down. A dictation
  // that's starting or running keeps it — that's whose card it is now.
  if (dictation.getState() === "idle") windows.hideOverlay();
}

/** @param {string} next pipeline state */
function onDictationState(next) {
  // A new dictation takes the card back. The banner has had its say; the tray
  // and Settings still carry the update.
  if (next !== "idle") hidePrompt();
  else if (promptPending) showPrompt();
}

/** "Later": gone for this run, asked again on the next launch. */
function dismissPrompt() {
  hidePrompt();
}

/**
 * "Don't remind me": no more banners, no more toasts. Checks keep running, so
 * the tray and Settings still offer the update — this silences the
 * interruption, it doesn't hide the update.
 */
function stopReminding() {
  saveUpdates({ remind: false });
  remindWasOn = false;
  hidePrompt();
}

/**
 * The one-click path: download (unless already downloaded), verify, install.
 * For installs we can't perform (portable/deb/translocated) this opens the
 * releases page instead.
 */
async function startUpdate() {
  if (state.method === "open-releases") {
    // Not awaited (callers fire and forget): a browser that won't open is logged.
    shell
      .openExternal(feed.RELEASES_PAGE)
      .catch((err) => logger.warn(`could not open the releases page: ${err?.message}`));
    hidePrompt(); // the browser has it from here
    return;
  }
  if (state.status === "ready") return installNow();
  if (state.status !== "available" && state.status !== "error") return;
  if (!pendingInfo) {
    await check({ manual: true });
    if (!pendingInfo) return;
  }
  const info = pendingInfo;

  setState({ status: "downloading", progress: { received: 0, total: info.size, fraction: 0 } });
  downloadController = new AbortController();
  try {
    staged = { path: await downloadAsset(info, downloadController.signal), sha512: info.sha512 };
  } catch (err) {
    const aborted = /** @type {AbortController} */ (downloadController).signal.aborted;
    downloadController = null;
    setState(
      aborted
        ? { status: "available", progress: null }
        : { status: "error", error: /** @type {Error} */ (err).message, progress: null }
    );
    if (!aborted) logger.error(`update download failed: ${/** @type {Error} */ (err).message}`);
    return;
  }
  downloadController = null;
  setState({ status: "ready", progress: null });

  // Don't yank the app out from under a dictation in progress: hold at
  // "Restart to update" and let the user (or the tray item) finish the job.
  if (dictation.getState() !== "idle") {
    logger.info("update downloaded; waiting for dictation to finish");
    return;
  }
  return installNow();
}

function cancel() {
  if (downloadController) downloadController.abort();
}

function skipVersion() {
  if (!state.latest) return;
  saveUpdates({ skippedVersion: state.latest });
  pendingInfo = null;
  setState({ status: "idle", latest: null });
}

// Updates stage in userData, never the shared system temp dir: on Linux that
// is /tmp, where another local user could pre-create the directory and swap
// the verified download for their own binary before it is installed (#186).
const updateDirPath = () => path.join(app.getPath("userData"), "updates");

// Whether this runtime has POSIX uids and mode bits (not Windows, where
// %APPDATA% is per-user anyway).
const hasUid = () => typeof process.getuid === "function";

// Without uids every entry counts as ours.
const ownedByUs = (/** @type {fs.Stats} */ st) =>
  !hasUid() || st.uid === /** @type {() => number} */ (process.getuid)();

// A real directory (not a symlink), ours, and closed to group/other.
const isPrivateDir = (/** @type {fs.Stats} */ st) =>
  st.isDirectory() && ownedByUs(st) && (!hasUid() || !(st.mode & 0o077));

/**
 * The staging dir, created 0700. Anything else found at its path — a symlink
 * (dangling or not), a file, someone else's dir, or one writable by
 * group/other — is replaced (rm removes a symlink itself, never its target)
 * rather than trusted.
 */
function ensureUpdateDir() {
  const dir = updateDirPath();
  /** @type {fs.Stats | null} */
  let st = null;
  try {
    st = fs.lstatSync(dir);
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code !== "ENOENT") throw err;
  }
  if (st && !isPrivateDir(st)) {
    fs.rmSync(dir, { recursive: true, force: true });
    st = null;
  }
  if (!st) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * Write a file without following a symlink planted at its path: remove
 * whatever is there, then create exclusively ("wx" fails on anything that
 * reappeared in between).
 *
 * @param {string} file
 * @param {string} content
 * @param {number} mode
 */
function writeFresh(file, content, mode) {
  fs.rmSync(file, { recursive: true, force: true });
  fs.writeFileSync(file, content, { mode, flag: "wx" });
}

/**
 * Stream the release asset to the staging dir, verifying its sha512 in the
 * same pass. A verified file from an earlier attempt is reused as-is. Refused
 * up front when it won't fit on the disk; a transfer that receives nothing for
 * DOWNLOAD_IDLE_MS fails as stalled (an error, not a cancel), and a disk that
 * fills mid-stream is reported in plain words.
 *
 * @param {UpdateInfo} info
 * @param {AbortSignal} signal
 * @returns {Promise<string>} path of the verified file
 */
async function downloadAsset(info, signal) {
  const dir = ensureUpdateDir();
  const dest = path.join(dir, path.basename(info.path));

  if (await isVerified(dest, info.sha512)) return dest;
  await guard.ensureFreeSpace(dir, info.size);

  const watchdog = guard.idleWatchdog(guard.DOWNLOAD_IDLE_MS, signal);
  try {
    await streamAsset(info, dest, watchdog);
  } catch (err) {
    if (watchdog.stalled) throw guard.stalledError(guard.DOWNLOAD_IDLE_MS);
    throw guard.asDiskFull(err);
  } finally {
    watchdog.stop();
  }
  return dest;
}

/**
 * @param {{ path: string, version: string, sha512: string, size: number }} info
 * @param {string} dest
 * @param {ReturnType<typeof guard.idleWatchdog>} watchdog
 */
async function streamAsset(info, dest, watchdog) {
  const { signal } = watchdog;
  const part = `${dest}.part`;
  const url = feed.assetUrl(feedBase(), info.version, info.path, {
    overridden: feedOverridden(),
  });

  let body;
  if (url.startsWith("file://")) {
    body = fs.createReadStream(fileURLToPath(url));
  } else {
    const res = await httpFetch(url, { signal });
    if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`);
    body = Readable.fromWeb(res.body);
  }

  const hash = crypto.createHash("sha512");
  let received = 0;
  let lastFraction = 0;
  const meter = new Transform({
    transform(chunk, _enc, cb) {
      const total = info.size || 0;
      // Stop at the feed's size: a host that keeps sending must not fill the
      // disk before the checksum after the stream could catch it.
      if (total && received + chunk.length > total) {
        cb(new Error("The download was larger than expected and was discarded; try updating again."));
        return;
      }
      watchdog.touch();
      hash.update(chunk);
      received += chunk.length;
      const fraction = total ? received / total : 0;
      // Chunk-rate updates would rebuild the tray menu constantly; 1% steps
      // are plenty for a progress bar.
      if (fraction - lastFraction >= 0.01 || received === total) {
        lastFraction = fraction;
        setState({ progress: { received, total, fraction } });
      }
      cb(null, chunk);
    },
  });

  try {
    // Remove, then create exclusively, as writeFresh does: a symlink planted
    // at `part` is replaced instead of written through.
    await fsp.rm(part, { recursive: true, force: true });
    const out = fs.createWriteStream(part, { flags: "wx", mode: 0o600 });
    await streamPipeline(body, meter, out, { signal });
    const got = hash.digest("base64");
    if (got !== info.sha512) {
      throw new Error("Checksum mismatch — the download was corrupted and discarded; try updating again.");
    }
    await fsp.rename(part, dest);
  } catch (err) {
    await fsp.rm(part, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * @param {string} file
 * @param {string} sha512
 */
async function isVerified(file, sha512) {
  try {
    // A symlink (or anything but a plain file) is never ours: refuse it
    // rather than hash whatever it points at.
    if (!(await fsp.lstat(file)).isFile()) return false;
    const hash = crypto.createHash("sha512");
    await /** @type {Promise<void>} */ (
      new Promise((resolve, reject) => {
        const stream = fs.createReadStream(file);
        stream.on("data", (chunk) => hash.update(chunk));
        stream.on("end", resolve);
        stream.on("error", reject);
      })
    );
    return hash.digest("base64") === sha512;
  } catch {
    return false;
  }
}

/**
 * Re-verify the staged asset, then hand off to the platform installer and
 * quit. Never rejects: callers fire and forget, the outcome lands in state.
 */
async function installNow() {
  if (state.status !== "ready" || !staged) return;
  // Before any state change or spawn: once the installer runs, a quit the
  // user then cancels would leave it racing the live app (or the update
  // stuck at "installing"). Declining keeps "Restart to update" on offer.
  let confirmed = false;
  try {
    confirmed = confirmInstall() === true;
  } catch (err) {
    logger.warn(`update install confirmation failed: ${/** @type {Error} */ (err).message}`);
  }
  if (!confirmed) {
    logger.info("update install postponed: not confirmed (an uncopied correction or a Settings change still applying)");
    return;
  }
  // Set before the await so a second click can't start a second install.
  setState({ status: "installing" });
  const { path: file, sha512 } = staged;
  if (!(await isVerified(file, sha512))) {
    logger.error(`update install refused: ${file} no longer matches its sha512`);
    staged = null;
    await fsp.rm(file, { force: true }).catch(() => {});
    setState({
      status: "error",
      error: "The downloaded update no longer matches its checksum and was discarded — try updating again.",
    });
    return;
  }
  try {
    if (installKind === "nsis") await installWindows(file);
    else if (installKind === "mac-app") await installMac(file);
    else if (installKind === "appimage") await installLinux(file);
    else {
      logger.info(`dry-run: would install ${file} (${installKind})`);
      setState({ status: "ready" });
    }
  } catch (err) {
    logger.error(`update install failed: ${/** @type {Error} */ (err).message}`);
    // A coded failure (a refused signature) is shown translated, its raw
    // detail only logged above; the others are our own sentences.
    setState({ status: "error", error: codedText(err) ?? /** @type {Error} */ (err).message });
  }
}

// Asked right before an installer hands off (nothing started yet): false (a
// correction draft kept, or the prompt failing) puts the update back at
// "ready", so "Restart to update" is offered again, and starts nothing.
function handoffConfirmed() {
  let confirmed = false;
  try {
    confirmed = confirmHandoff() === true;
  } catch (err) {
    logger.warn(`update hand-off confirmation failed: ${/** @type {Error} */ (err).message}`);
  }
  if (!confirmed) {
    logger.info("update install postponed before the installer started: not confirmed (an uncopied correction)");
    setState({ status: "ready" });
  }
  return confirmed;
}

// The installer or swap script is running: quit, and from here on no window
// may cancel it (main.js before-quit reads installHandedOff()).
function quitForInstall() {
  handedOff = true;
  app.quit();
}

/** True once an installer or swap script is running and the app is quitting for it. */
function installHandedOff() {
  return handedOff;
}

// --- Windows -----------------------------------------------------------

// The same flags electron-updater passes to the NSIS installer: silent
// upgrade over the existing install, relaunch when done.
/** @param {string} setupExe */
async function installWindows(setupExe) {
  if (!handoffConfirmed()) return;
  await spawnDetached(setupExe, ["/S", "--force-run"], { detached: true, stdio: "ignore" });
  quitForInstall();
}

// Start a detached child and resolve once it is running, or reject if it can't
// start (antivirus quarantined it, the file vanished): quitting first would
// leave the app closed and not updated, with the failure an uncaught 'error'.
/**
 * @param {string} command
 * @param {string[]} args
 * @param {import("node:child_process").SpawnOptions} options
 * @returns {Promise<void>}
 */
function spawnDetached(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, options);
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve(undefined);
    });
  });
}

// --- macOS -------------------------------------------------------------

// Replace the running .app bundle. The swap itself happens in a detached
// shell script after this process exits; the script also strips the
// quarantine attribute so the updated app opens without Gatekeeper's
// "downloaded from the internet" dialog. Releases are Developer ID signed and
// notarized, so a manual download opens after that one confirmation too.
const MAC_SWAP_SCRIPT = `#!/bin/sh
# earheart update swap: $1=pid $2=old-bundle $3=new-bundle
PID="$1"; OLD="$2"; NEW="$3"
i=0
while kill -0 "$PID" 2>/dev/null; do
  i=$((i+1)); [ "$i" -gt 60 ] && echo "timed out waiting for app exit" && exit 1
  sleep 0.5
done
rm -rf "$OLD.update-old"
mv "$OLD" "$OLD.update-old" || exit 1
if mv "$NEW" "$OLD"; then
  rm -rf "$OLD.update-old"
else
  mv "$OLD.update-old" "$OLD"
  echo "swap failed, rolled back" && exit 1
fi
/usr/bin/xattr -dr com.apple.quarantine "$OLD" 2>/dev/null || true
open "$OLD"
`;

// Generous: execFileAsync's 10 s default would read a slow disk as a failure.
const EXTRACT_TIMEOUT_MS = 5 * 60 * 1000;

/** @param {string} zipPath */
async function installMac(zipPath) {
  const bundle = path.resolve(process.execPath, "..", "..", "..");
  if (!bundle.endsWith(".app")) {
    throw new Error(`Not running from an app bundle (${bundle})`);
  }
  try {
    fs.accessSync(path.dirname(bundle), fs.constants.W_OK);
  } catch {
    throw new Error(`Can't write to ${path.dirname(bundle)} — download the update manually from the releases page`);
  }

  const staging = path.join(path.dirname(zipPath), "staging");
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
  // Asynchronous, like the signature check: extracting a ~200 MB bundle takes
  // seconds, and a synchronous spawn froze hotkeys, the tray and IPC for them.
  try {
    await execFileAsync("/usr/bin/ditto", ["-xk", zipPath, staging], { timeout: EXTRACT_TIMEOUT_MS });
  } catch (err) {
    throw new Error(`Could not extract the update: ${/** @type {Error} */ (err).message}`);
  }
  const newBundle = path.join(staging, path.basename(bundle));
  if (!fs.existsSync(path.join(newBundle, "Contents", "MacOS"))) {
    throw new Error("Update archive did not contain the app bundle");
  }
  const plist = fs.readFileSync(path.join(newBundle, "Contents", "Info.plist"), "utf8");
  const version = plist.match(/CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/);
  if (!version || version[1] !== state.latest) {
    throw new Error(`Downloaded app reports version ${version ? version[1] : "unknown"}, expected ${state.latest}`);
  }

  // Only Earheart's own Developer ID build is swapped in. A bundle that fails
  // the check throws here: installNow reports it and the running app stays.
  await verifyMacSignature(newBundle);

  // Our own download carries no quarantine flag (Electron doesn't opt into
  // LSFileQuarantineEnabled), but stripping it here costs nothing.
  await execFileAsync("/usr/bin/xattr", ["-dr", "com.apple.quarantine", newBundle], {
    timeout: EXTRACT_TIMEOUT_MS,
  }).catch(() => {});

  if (!handoffConfirmed()) return;
  await runDetachedScript(path.dirname(zipPath), "swap.sh", MAC_SWAP_SCRIPT, [bundle, newBundle]);
  quitForInstall();
}

// --- Linux (AppImage) ----------------------------------------------------

// Keep the user's chosen path/filename (launcher shortcuts and the XDG
// autostart entry point at it) and rename over the running file — the
// process keeps its open inode, so this is safe on Linux. Relaunching must
// wait for this process to exit or it would just hit the single-instance
// lock, so a tiny detached script does the waiting.
const LINUX_RELAUNCH_SCRIPT = `#!/bin/sh
# earheart update relaunch: $1=pid $2=appimage
PID="$1"; APP="$2"
i=0
while kill -0 "$PID" 2>/dev/null; do
  i=$((i+1)); [ "$i" -gt 60 ] && exit 1
  sleep 0.5
done
exec "$APP"
`;

/** @param {string} newAppImage */
async function installLinux(newAppImage) {
  const target = process.env.APPIMAGE;
  if (!target) throw new Error("APPIMAGE is not set");
  // Before the running AppImage is replaced, not just before the relaunch.
  if (!handoffConfirmed()) return;
  const part = `${target}.update.part`;
  try {
    // Remove, then copy exclusively, so a symlink planted at `part` is
    // replaced instead of written through.
    fs.rmSync(part, { force: true });
    fs.copyFileSync(newAppImage, part, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(part, 0o755);
    fs.renameSync(part, target);
  } catch (err) {
    // Best effort: a cleanup failure (say, a directory at `part`) must not
    // hide the error below.
    try {
      fs.rmSync(part, { force: true });
    } catch {}
    throw new Error(
      `Can't replace ${target} (${/** @type {Error} */ (err).message}) — download the update manually from the releases page`
    );
  }

  await runDetachedScript(path.dirname(newAppImage), "relaunch.sh", LINUX_RELAUNCH_SCRIPT, [target]);
  quitForInstall();
}

// Write `content` to dir/name and run it detached as `sh script <pid> ...args`,
// logging to userData/update.log, so it can outlive this process.
/**
 * @param {string} dir
 * @param {string} name
 * @param {string} content
 * @param {string[]} args
 */
async function runDetachedScript(dir, name, content, args) {
  const script = path.join(dir, name);
  writeFresh(script, content, 0o755);
  const log = fs.openSync(path.join(app.getPath("userData"), "update.log"), "a");
  try {
    await spawnDetached("/bin/sh", [script, String(process.pid), ...args], {
      detached: true,
      stdio: ["ignore", log, log],
    });
  } finally {
    fs.closeSync(log);
  }
}

// --- housekeeping ---------------------------------------------------------

// Clear droppings from a previous update: everything in the staging dir but a
// download of a version newer than this one (kept for reuse), the staging dir
// older versions used in the shared temp dir and, on macOS, a leftover
// .update-old bundle if the swap script's own cleanup lost a race with shutdown.
async function sweepLeftovers() {
  await sweepUpdateDir(updateDirPath());
  await sweepLegacyDir(path.join(app.getPath("temp"), "earheart-update"));
  if (installKind === "mac-app") {
    const bundle = path.resolve(process.execPath, "..", "..", "..");
    await fsp.rm(`${bundle}.update-old`, { recursive: true, force: true });
  }
}

// Only sweep inside the staging dir when it passes the same check ensureUpdateDir()
// applies; otherwise leave it for the next download to replace, rather than
// deleting through a symlink or inside someone else's dir. Installers are
// 100-200 MB and this dir, unlike the system temp dir, is never pruned by the
// OS, so once a version is running its download goes too.
/** @param {string} dir */
async function sweepUpdateDir(dir) {
  let st;
  try {
    st = await fsp.lstat(dir);
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === "ENOENT") return;
    throw err;
  }
  if (!isPrivateDir(st)) return;
  for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
    const version = entry.name.match(/\d+\.\d+\.\d+/);
    const pending =
      entry.isFile() && !entry.name.endsWith(".part") && version && feed.compareVersions(version[0], state.current) > 0;
    if (pending) continue;
    // One at a time: a just-finished Windows installer may still be running.
    await fsp
      .rm(path.join(dir, entry.name), { recursive: true, force: true })
      .catch((err) => logger.warn(`could not remove ${entry.name}: ${/** @type {Error} */ (err).message}`));
  }
}

// Before #186 updates staged in <temp>/earheart-update. Remove it if it is
// ours; a symlink there is unlinked, never followed; another user's is left.
/** @param {string} dir */
async function sweepLegacyDir(dir) {
  let st;
  try {
    st = await fsp.lstat(dir);
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === "ENOENT") return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    await fsp.rm(dir, { force: true });
  } else if (ownedByUs(st)) {
    await fsp.rm(dir, { recursive: true, force: true });
  } else {
    logger.warn(`left ${dir} alone: it belongs to another user`);
  }
}

module.exports = {
  init,
  getState,
  check,
  startUpdate,
  installNow,
  installHandedOff,
  cancel,
  skipVersion,
  dismissPrompt,
  stopReminding,
  onSettingsChanged,
  dispose,
};
