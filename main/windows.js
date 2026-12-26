// Window management: the recording overlay (a small always-on-top card that
// also owns the microphone), Settings, the first-run wizard, correction editor
// and the voice command card.

const electron = require("electron");
const { BrowserWindow, screen, dialog, nativeTheme } = electron;
const path = require("node:path");
const settings = require("./settings");
const logger = require("./util/logger");
const { guardNavigation } = require("./window-guard");
const { guardIpc, registerWindow } = require("./ipc-guard");
const { watchNotch } = require("./mac-notch");
const { watchTaskbar } = require("./windows-taskbar");
const {
  canDockToEdges,
  isNearEdge,
  nearestEdge,
  hasTaskbar,
  edgeMinHeight,
  alongEdge,
  edgeBounds,
} = require("./overlay-edges");
const { t } = require("./i18n");

const PRELOAD = path.join(__dirname, "..", "preload.js");
const RENDERER = path.join(__dirname, "..", "renderer");

// Wide enough for the control row (status word, waveform, timer,
// pause/done/discard keys) to keep a generous waveform.
const OVERLAY_WIDTH = 500;
// A deliberate floor a few px above the base card, not its measured height:
// the card (grip ~14px + 44px control row + 8px bottom margin + 2px border,
// plus 12px window margin top/bottom) reports ~90px via overlay:resize and is
// floored back up to this. The slack is transparent window above a
// bottom-anchored card — invisible — and keeping the old value means saved
// dragged positions (bottom-anchored against it, see overlayCustomPosition)
// don't jump on upgrade.
const OVERLAY_HEIGHT = 95;
const FLOAT_GRIP = 24; // the bottom margin, and enough of the card to hold
const NOTCH_CONTROLS_HEIGHT = 48; // the fixed row below the camera in overlay.css
// A renderer that dies on load (a GPU or driver bug) would otherwise be
// reloaded forever, burning CPU. The first death reloads at once; each further
// one within the window waits twice as long as the last; past the limit the
// overlay stops reloading until the user asks for it again.
const OVERLAY_CRASH_WINDOW_MS = 60_000;
const OVERLAY_MAX_RELOADS = 4; // the 5th death within the window gives up
const OVERLAY_RELOAD_BASE_MS = 500; // 2nd death: 1 s, 3rd: 2 s, 4th: 4 s
// Matches the card's fade-out transition in overlay.css.
const OVERLAY_FADE_MS = 200;
const DISPLAY_EVENTS = ["display-added", "display-removed", "display-metrics-changed"];
// Match --ink in each palette of renderer/tokens.css (which every framed
// window loads), so no window flashes the other palette before its stylesheet
// paints (test/theme-contract.test.js pins both).
const INK_COLORS = { dark: "#090b0c", light: "#ffffff" };

// The ink of the palette the stylesheets resolve right now: nativeTheme
// follows the Appearance setting (main/appearance.js) and, on "system", the OS.
function inkColor() {
  return nativeTheme.shouldUseDarkColors ? INK_COLORS.dark : INK_COLORS.light;
}

/** @type {Electron.BrowserWindow | null} */
let overlayWindow = null;
/** @type {Electron.BrowserWindow | null} */
let settingsWindow = null;
/** @type {Electron.BrowserWindow | null} */
let wizardWindow = null;
/** @type {((height: number) => void) | null} */
let fitWizard = null;
/** @type {Electron.BrowserWindow | null} */
let correctionWindow = null;
/** @type {Electron.BrowserWindow | null} */
let paletteWindow = null;
let correctionText = "";
let correctionDirty = false;
// Settings has a change still to apply (the page reports it, settings:dirty),
// and what to run once a held close has let the page send it and closed the
// window (a quit or an install waiting on it). See requestSettingsClose().
let settingsDirty = false;
/** @type {(() => void) | null} */
let afterSettingsClose = null;
// A held close the page hasn't finished yet: the timer that gives up on it
// (SETTINGS_ANSWER_MS).
/** @type {NodeJS.Timeout | null} */
let settingsAnswerTimer = null;
/** @type {Electron.BrowserWindow | null} */
let commandWindow = null; // the voice command card (#344)
/** @typedef {import("./overlay-edges").Edge} Edge */
// Set when the user drags the card: the floating window's base-height corner.
// Dropped on an edge, also which one, how far along it, and the id of the
// display: x and y can end up on its neighbour when a scale changes.
/** @typedef {{x: number, y: number, edge?: Edge, along?: number, display?: number}} OverlayPosition */
/** @type {OverlayPosition | null} */
let overlayCustomPosition = null;
/** @type {Electron.Rectangle | null} */
let overlayNotch = null; // the physical cutout, in screen coordinates
let dockedHeight = 0; // camera row only, zero away from the notch
/** @type {import("./windows-taskbar").Taskbar | null} */
let taskbar = null;
/** @type {Edge | null} */
let dockedEdge = null; // the screen edge or taskbar the card is docked at now
let notchDockedOnce = false; // only an intentional drop teaches the gesture
// Docked where the words grow down from the controls, not up.
const growsDown = () => dockedEdge === "top" || dockedHeight > 0;
/**
 * @typedef {object} DragOrigin
 * @property {number} winX
 * @property {number} winY
 * @property {number} pointerX
 * @property {number} pointerY
 * @property {boolean} moved
 * @property {boolean} atDock over the notch
 * @property {number} lift from the card in winX/winY to the window's bottom
 * @property {HeldCard} [held] where the pointer holds it now
 * @property {Edge | null} [target] the edge where a drop would dock it
 * @property {{position: OverlayPosition | null}} [docked] the dock it is being pulled from
 */
/** @typedef {{card: Electron.Rectangle, display: Electron.Display}} HeldCard */
/** @type {DragOrigin | null} */
let overlayDragOrigin = null;
/** @type {NodeJS.Timeout | null} */
let overlayHideTimer = null;
let overlayPinned = false; // update prompt holds the card on screen
let overlayRendererReloading = false;
// The overlay's crash-loop guard (audit L4): when its renderer died recently,
// a reload waiting out its backoff, and whether it gave up. The hooks live
// here, not per createOverlay() call: the pipeline recreates the overlay with
// no arguments.
/** @type {number[]} */
let overlayCrashes = []; // timestamps of recent renderer deaths
/** @type {NodeJS.Timeout | null} */
let overlayReloadTimer = null;
/** @type {(() => void) | null} */
let overlayReloadNow = null; // runs the waiting reload at once
let overlayGaveUp = false;
/** @type {(() => void) | null} */
let onRendererGoneHook = null;
/** @type {(() => void) | null} */
let onCrashLoopHook = null;
// An error status held while the overlay's renderer reloads (sendToOverlay).
/** @type {{channel: IpcEventChannel, payload: unknown} | null} */
let pendingOverlayStatus = null;
// The wake event (#353) after which the overlay window is stale, until it is
// replaced (by the wake timer or the next createOverlay()). See
// replaceOverlayAfterWake().
/** @type {string | null} */
let overlayStaleAfter = null;
// Set when the window was replaced after a wake; the next show logs what the
// window server reports, so a recurrence can be told apart from earheart.log.
/** @type {string | null} */
let overlayWakeCheck = null;
// The bounds moveOverlay() last asked for, for that log line and for Windows
// (currentBounds), and the scale of the display they were on.
/** @type {Electron.Rectangle | null} */
let overlayRequestedBounds = null;
/** @type {number | undefined} */
let overlayScale;
// Replaces the stale window shortly after an idle wake (replaceOverlayAfterWake).
/** @type {ReturnType<typeof setTimeout> | null} */
let overlayWakeTimer = null;
// Long enough for the window server to serve the session again after a wake,
// short enough to be done before the user's first dictation.
const OVERLAY_WAKE_REPLACE_MS = 2000;
// The pipeline's busy check, handed over by the wake (main/wake.js). A
// replacement never runs while a dictation records or processes.
/** @type {() => boolean} */
let overlayBusy = () => false;

/**
 * @param {Electron.BrowserWindow | null | undefined} win
 * @returns {win is Electron.BrowserWindow}
 */
const alive = (win) => Boolean(win && !win.isDestroyed());

// Load a page without leaving a floating promise: a window closed or
// re-navigated mid-load rejects with ERR_ABORTED, which would otherwise end
// up as an unhandled rejection in the log, hiding a real load failure.
/**
 * @param {Electron.BrowserWindow} win
 * @param {string} role
 * @param {string} file
 * @param {Electron.LoadFileOptions} [options]
 */
function loadPage(win, role, file, options) {
  Promise.resolve(win.loadFile(path.join(RENDERER, file), options)).catch((err) =>
    logger.warn(`${role} window: page load failed: ${err?.message || err}`)
  );
}

// Every app window goes through here: the same preload with this window's role
// (preload.js gives each role only the IPC channels its page uses; the role
// travels on the renderer's command line, out of the page's reach), context
// isolation, and the navigation guard that keeps that bridge on our own page.
// macOS: make a window a non-activating panel (Electron adds
// NSWindowStyleMaskNonactivatingPanel). focusable:false only keeps a window
// from becoming key: a click on it still brought Earheart to the front, so
// the paste that followed landed in Earheart instead of the user's text box
// (reported: start with the hotkey, click Finish). A non-activating panel
// takes the click without activating the app, so the user's app keeps the
// focus throughout. Electron documents the type as also putting the window
// on every Space. For the overlay and the command card, both of which paste
// into whatever had focus.
function nonActivating() {
  return process.platform === "darwin" ? { type: "panel" } : {};
}

/**
 * @param {string} role
 * @param {Electron.BrowserWindowConstructorOptions} options
 * @returns {Electron.BrowserWindow}
 */
function createAppWindow(role, { webPreferences, ...options }) {
  const win = new BrowserWindow({
    ...options,
    webPreferences: {
      ...webPreferences,
      // No window uses Chromium's spellchecker (every text field opts out:
      // they hold dictated words, names and code, not prose to correct), and
      // on Windows and Linux merely enabling it downloads Hunspell
      // dictionaries from Google's servers. After the spread, so no caller can
      // turn it back on. The session-wide switch, which is what actually stops
      // the download, is window-guard.js disableSpellchecker.
      spellcheck: false,
      // DevTools would hand this window's bridge (settings:get and the rest)
      // to whoever is at the keyboard; a release has no use for them.
      devTools: !electron.app?.isPackaged,
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: [`--earheart-role=${role}`],
    },
  });
  guardNavigation(win.webContents, {
    onBlocked: (what, url) => logger.warn(`${role} window: blocked ${what}${url ? ` to ${url}` : ""}`),
  });
  // Main's half of the role: IPC handlers answer this window only on its
  // role's channels (main/ipc-guard.js).
  registerWindow(win.webContents, role);
  return win;
}

// Settings and the wizard keep one instance each: a second open brings the
// existing window forward instead.
/** @param {Electron.BrowserWindow} win */
function bringForward(win) {
  win.show();
  win.focus();
  return win;
}

// Settings and the wizard: framed, and ink-painted until their stylesheet lands.
/**
 * @param {string} role
 * @param {Electron.BrowserWindowConstructorOptions} options
 */
function createFormWindow(role, options) {
  return createAppWindow(role, {
    ...options,
    autoHideMenuBar: true,
    backgroundColor: inkColor(),
    icon: path.join(__dirname, "..", "assets", "icon.png"),
  });
}

// The menu bar keeps the work area below the camera. If it is hidden the work
// area may reach the top of the screen, where the camera would cover the card.
/**
 * @param {{x: number, y: number}} point
 * @returns {Electron.Display}
 */
function displayAt({ x, y }) {
  const display = screen.getDisplayNearestPoint({ x, y });
  const { workArea } = display;
  const covered = overlayNotch ? overlayNotch.y + overlayNotch.height - workArea.y : 0;
  if (covered <= 0 || display.id !== screen.getPrimaryDisplay().id) return display;
  return { ...display, workArea: { ...workArea, y: workArea.y + covered, height: workArea.height - covered } };
}

// Clamp a top-left position so the window stays on-screen. The height matters
// for the bottom bound: a transcript-grown overlay is taller than OVERLAY_HEIGHT,
// so pass its actual height (defaulting to the base card height) or the window's
// bottom edge can be dragged off the work area.
/**
 * @param {number} x
 * @param {number} y
 * @param {number} [height]
 * @param {Electron.Rectangle} [workArea]
 */
function clampToWorkArea(x, y, height = OVERLAY_HEIGHT, workArea = displayAt({ x, y }).workArea) {
  return {
    x: Math.min(Math.max(x, workArea.x), workArea.x + workArea.width - OVERLAY_WIDTH),
    y: Math.min(Math.max(y, workArea.y), workArea.y + workArea.height - height),
  };
}

// Restore the position the user last dragged the card to, saved in settings.
// Only honoured if the base-height card still fits entirely on a connected
// display's work area: a spot remembered from a monitor that's since been
// unplugged (or a resolution that shrank) must not strand the card off-screen,
// so it falls back to automatic placement instead. Display changes while
// the app is running are handled separately: overlayPosition() re-clamps on
// every show. A docked card can't be stranded, so it always keeps its edge, on
// the nearest display that is left.
function restoreOverlayPosition() {
  const { x, y, edge, along, display, notchDockedOnce: learned } = settings.get().overlay ?? {};
  notchDockedOnce = learned === true;
  overlayCustomPosition = null;
  if (typeof x !== "number" || typeof y !== "number") return;
  if (edge && canDockToEdges()) {
    overlayCustomPosition = { x, y, edge, along, display };
    return;
  }
  const fits = screen
    .getAllDisplays()
    .some(
      ({ workArea }) =>
        x >= workArea.x &&
        y >= workArea.y &&
        x + OVERLAY_WIDTH <= workArea.x + workArea.width &&
        y + OVERLAY_HEIGHT <= workArea.y + workArea.height
    );
  if (fits) overlayCustomPosition = { x, y };
}

function overlayPosition() {
  if (overlayCustomPosition) {
    // Re-clamp in case displays changed since the user dragged it there.
    const { x, y, display } = overlayCustomPosition;
    const docked = display === undefined ? undefined : screen.getAllDisplays().find(({ id }) => id === display);
    return clampToWorkArea(x, y, OVERLAY_HEIGHT, docked?.workArea);
  }
  const { workArea } = screen.getPrimaryDisplay();
  return {
    x: Math.round(workArea.x + (workArea.width - OVERLAY_WIDTH) / 2),
    y: Math.round(workArea.y + workArea.height - OVERLAY_HEIGHT - 24),
  };
}

// Windows reads a window back a pixel or two larger than it was set at 125% or
// 150%. Fed into the next move, that grows the card on every step of a drag.
// Wayland reports no position at all. So go by the bounds last asked for.
/**
 * @param {Electron.BrowserWindow} win
 * @returns {Electron.Rectangle}
 */
function currentBounds(win) {
  if (overlayRequestedBounds) return overlayRequestedBounds;
  const [x, y] = win.getPosition();
  const [width, height] = win.getSize();
  return { x, y, width, height };
}

/**
 * @param {Electron.BrowserWindow} win
 * @param {Electron.Rectangle} bounds
 */
function moveOverlay(win, bounds) {
  overlayRequestedBounds = bounds;
  win.setBounds(bounds);
  if (process.platform !== "win32") return;
  // On a display with another scale Windows resizes the window after the move.
  // Ask again, so it ends up the size we set.
  const { scaleFactor } = displayAt(bounds);
  if (scaleFactor !== overlayScale) win.setBounds(bounds);
  overlayScale = scaleFactor;
}

// An update prompt floats, and so does the bar in Windows high contrast, where a
// dock would have no outline. A saved edge is kept for afterwards. "Increase
// contrast" on macOS sets the same flag, but leaves the dock's colours alone.
const dockingSuspended = () =>
  overlayPinned || (process.platform === "win32" && nativeTheme.shouldUseHighContrastColors);

// The edge the card was dropped on, or the Windows taskbar if it was never
// moved. The notch is placeOverlay()'s.
/** @returns {Edge | null} */
function overlayEdge() {
  if (!canDockToEdges() || dockingSuspended()) return null;
  if (overlayCustomPosition) return overlayCustomPosition.edge ?? null;
  return taskbar ? "bottom" : null;
}

/**
 * @param {Edge} edge
 * @param {number} height
 */
function dockBounds(edge, height) {
  return edgeBounds(edge, overlayCustomPosition?.along ?? 0.5, height, displayAt(overlayPosition()));
}

/** @param {Electron.BrowserWindow} win */
function placeOverlay(win) {
  dockedEdge = overlayEdge();
  dockedHeight = 0;
  if (overlayNotch && !overlayCustomPosition && !overlayPinned) {
    dockedHeight = overlayNotch.height;
    // Leave at least 104 points on either side of the camera for the live
    // indicator and clock. The controls start directly below it.
    const width = Math.max(360, overlayNotch.width + 208);
    moveOverlay(win, {
      x: Math.round(overlayNotch.x + (overlayNotch.width - width) / 2),
      y: overlayNotch.y,
      width,
      height: dockedHeight + NOTCH_CONTROLS_HEIGHT,
    });
  } else if (dockedEdge) {
    moveOverlay(win, dockBounds(dockedEdge, edgeMinHeight(dockedEdge)));
  } else {
    moveOverlay(win, { ...overlayPosition(), width: OVERLAY_WIDTH, height: OVERLAY_HEIGHT });
  }
}

// Continue the Windows taskbar's own colour where one is showing. Anywhere else
// the card keeps the app's.
/** @param {Edge} edge */
function dockTint(edge) {
  if (!hasTaskbar(edge, displayAt(overlayPosition())))
    return { color: inkColor(), dark: nativeTheme.shouldUseDarkColors, muted: true };
  return (
    (edge === "bottom" && taskbar?.tint) || {
      color: null,
      dark: nativeTheme.shouldUseDarkColorsForSystemIntegratedUI,
      muted: true,
    }
  );
}

function showOverlayCard() {
  const teach = overlayNotch && !dockedHeight && !overlayPinned && !notchDockedOnce;
  const target = overlayDragOrigin?.target;
  const aboveTaskbar = target === "bottom" && hasTaskbar(target, displayAt(overlayPosition()));
  sendToOverlay("overlay:show", {
    notchHeight: dockedHeight,
    notchHint: overlayDragOrigin?.atDock ? "release" : teach && !target ? "drag" : null,
    ...(dockedEdge && { taskbar: { ...dockTint(dockedEdge), edge: dockedEdge } }),
    ...(target && { edgeHint: aboveTaskbar ? "taskbar" : target }),
  });
}

// ---- Dragging, where the notch and every edge of the screen are docks ----
// The window can be a whole take tall, grows under the pointer, and stops at
// the screen while the pointer goes on. So what docks is a card of the base
// height, held where the pointer has it, on the display the pointer is on.

/**
 * @param {Electron.BrowserWindow} win
 * @param {number} x
 * @param {number} y
 */
function startDrag(win, x, y) {
  const { x: left, y: top, width, height } = currentBounds(win);
  const slack = width - OVERLAY_WIDTH;
  const winX = left + (dockedEdge === "left" ? 0 : dockedEdge === "right" ? slack : slack / 2);
  const docked = dockedEdge || dockedHeight;
  const base = growsDown() ? top : top + height - OVERLAY_HEIGHT;
  // A tall card can be held far from its controls. Keep the pointer on the
  // part that docks, or it could never reach the edge.
  const winY = Math.min(Math.max(base, y - OVERLAY_HEIGHT), y);
  overlayDragOrigin = {
    winX,
    winY,
    lift: base - winY,
    pointerX: x,
    pointerY: y,
    moved: false,
    atDock: false,
    ...(docked && { docked: { position: overlayCustomPosition } }),
  };
}

/**
 * @param {Electron.BrowserWindow} win
 * @param {number} x
 * @param {number} y
 */
function moveDrag(win, x, y) {
  const origin = overlayDragOrigin;
  if (!origin) return;
  // At 200% the last pixel of a display reads as half a DIP short of the next
  // one, and Electron would round it over there.
  const display = displayAt({ x: Math.floor(x), y: Math.floor(y) });
  const { workArea } = display;
  const card = {
    x: Math.round(origin.winX + x - origin.pointerX),
    y: Math.round(origin.winY + y - origin.pointerY),
    width: OVERLAY_WIDTH,
    height: OVERLAY_HEIGHT,
  };
  origin.held = { card, display };
  const { height } = currentBounds(win);
  // While it is docked, go by where the bar itself would be, wherever on the
  // words it is held.
  const own = { ...card, y: card.y + origin.lift };
  const overNotch = atNotch({ card: own, display });
  // Only detach after leaving the drop zone. Otherwise a short pull from the
  // notch would immediately count as learning to dock.
  if (dockedHeight && overNotch) return;
  if (dockedEdge && !overNotch && isNearEdge(dockedEdge, own, workArea)) {
    // Slide along the edge. A nudge away from it, or within the pull of its
    // middle, moves nothing and must not replace automatic placement.
    const from = dockBounds(dockedEdge, height);
    const previous = overlayCustomPosition;
    overlayCustomPosition = {
      ...clampToWorkArea(own.x, own.y, OVERLAY_HEIGHT, workArea),
      edge: dockedEdge,
      along: alongEdge(dockedEdge, own, display),
      display: display.id,
    };
    const to = dockBounds(dockedEdge, height);
    if (from.x === to.x && from.y === to.y) overlayCustomPosition = previous;
    else {
      moveOverlay(win, to);
      origin.moved = true;
    }
    return;
  }
  const pulledLoose = dockedEdge || dockedHeight;
  // At the notch or a top edge the words hang below the controls, but above them
  // once the card floats. Held by those words, let it down until the pointer is
  // on it.
  if (growsDown()) origin.lift = Math.max(origin.lift, origin.pointerY + FLOAT_GRIP - OVERLAY_HEIGHT - origin.winY);
  dockedEdge = null;
  dockedHeight = 0;
  origin.moved = true;
  floatHeldCard(win, origin, Math.max(height, OVERLAY_HEIGHT));
  if ((aim(origin) || pulledLoose) && isOverlayVisible()) showOverlayCard();
}

// Where a drop would dock the card: at the notch first, then at an edge. The
// cue and the release both go by this. Returns whether it changed.
/** @param {DragOrigin} origin */
function aim(origin) {
  const { held, atDock, target = null } = origin;
  origin.atDock = !!held && atNotch(held);
  origin.target =
    !held || origin.atDock || !canDockToEdges() || dockingSuspended()
      ? null
      : nearestEdge(held.card, held.display.workArea);
  return origin.atDock !== atDock || origin.target !== target;
}

/** @param {HeldCard} held */
function atNotch({ card, display }) {
  if (!overlayNotch || overlayPinned || display.id !== screen.getPrimaryDisplay().id) return false;
  const dx = card.x + card.width / 2 - (overlayNotch.x + overlayNotch.width / 2);
  return Math.abs(dx) <= 80 && card.y - display.workArea.y <= 16;
}

// Put the floating window where the pointer holds its card. Also run when the
// words or the release cue change its height during the drag.
/**
 * @param {Electron.BrowserWindow} win
 * @param {DragOrigin} origin
 * @param {number} height
 */
function floatHeldCard(win, { held, lift }, height) {
  if (!held) return;
  const { card, display } = held;
  const { workArea } = display;
  const at = clampToWorkArea(card.x, card.y + lift + OVERLAY_HEIGHT - height, height, workArea);
  moveOverlay(win, { ...at, width: OVERLAY_WIDTH, height });
  const { edge, along } = overlayCustomPosition ?? {};
  overlayCustomPosition = {
    x: at.x,
    y: at.y + height - OVERLAY_HEIGHT,
    ...(edge && dockingSuspended() && { edge, along, display: display.id }),
  };
}

// The card is going away, or its place changed under the pointer. If this drag
// had pulled it off a dock, the dock is still where it belongs, as the settings
// file says.
function abandonDrag() {
  if (overlayDragOrigin?.docked) overlayCustomPosition = overlayDragOrigin.docked.position;
  overlayDragOrigin = null;
}

// The taskbar, the displays or the colours changed: a card on screen follows.
/** @param {Electron.BrowserWindow} win */
function settleOnEdges(win) {
  // watchNotch() reports a change to the notch itself.
  if (!isOverlayVisible() || dockedHeight) return;
  const origin = overlayDragOrigin;
  if (!dockedEdge && origin?.moved && origin.held) {
    // In the user's hand, maybe on a display that just went away.
    const { card } = origin.held;
    origin.held.display = displayAt({ x: card.x + card.width / 2, y: card.y + card.height / 2 });
    floatHeldCard(win, origin, currentBounds(win).height);
    aim(origin);
    showOverlayCard();
    return;
  }
  const { x, y, height } = currentBounds(win);
  if (overlayEdge() !== dockedEdge) {
    abandonDrag();
    placeOverlay(win);
  } else if (dockedEdge) {
    const bounds = dockBounds(dockedEdge, height);
    // A press that hasn't detached the bar belongs to the old edge.
    if (bounds.x !== x || bounds.y !== y) abandonDrag();
    // Set it even if it looks the same: Chromium moves a window by itself
    // when its work area shrinks.
    moveOverlay(win, dockBounds(dockedEdge, height));
  } else {
    moveOverlay(win, { ...clampToWorkArea(x, y, height), width: OVERLAY_WIDTH, height });
    return;
  }
  showOverlayCard();
}

// Window geometry IPC. Registered by init() from the
// composition root (main/main.js), like every other module's handlers, not
// as a side effect of requiring this file (#204). Idempotent.
let initialized = false;
function init() {
  if (initialized) return;
  initialized = true;
  const ipcMain = guardIpc(electron.ipcMain);
  ipcMain.on("wizard:resize", ({ sender }, { height }) => {
    if (sender === wizardWindow?.webContents && height > 0) fitWizard?.(height);
  });
  // Click-and-drag for the overlay card. The renderer streams absolute screen
  // coordinates; positioning from a recorded origin (instead of incremental
  // deltas) keeps the card glued to the cursor even if events are dropped.
  ipcMain.on(
    "overlay:drag-start",
    (_event, { x, y } = /** @type {IpcSendContract["overlay:drag-start"]["payload"]} */ ({})) => {
      const win = getOverlay();
      if (!win || typeof x !== "number" || typeof y !== "number") return;
      startDrag(win, x, y);
    }
  );

  ipcMain.on("overlay:drag", (_event, { x, y } = /** @type {IpcSendContract["overlay:drag"]["payload"]} */ ({})) => {
    const win = getOverlay();
    if (!win || !overlayDragOrigin) return;
    if (typeof x !== "number" || typeof y !== "number") return;
    if (!overlayDragOrigin.moved && Math.hypot(x - overlayDragOrigin.pointerX, y - overlayDragOrigin.pointerY) < 6)
      return;
    moveDrag(win, x, y);
  });

  // Persist the dragged position once, when the drag ends (saving from the
  // per-frame drag stream would rewrite the settings file on every mousemove),
  // so the card comes back to the same spot after a restart.
  ipcMain.on("overlay:drag-end", (_event, { cancelled }) => {
    const dragged = overlayDragOrigin;
    overlayDragOrigin = null;
    if (!dragged?.moved || !overlayCustomPosition) return;
    const win = getOverlay();
    const { atDock, target, held } = dragged;
    if (win && isOverlayVisible() && !cancelled && atDock) {
      overlayCustomPosition = null;
      placeOverlay(win);
      notchDockedOnce = true;
      showOverlayCard();
    } else if (win && isOverlayVisible() && !cancelled && target && held) {
      overlayCustomPosition.edge = target;
      overlayCustomPosition.along = alongEdge(target, held.card, held.display);
      overlayCustomPosition.display = held.display.id;
      placeOverlay(win);
      showOverlayCard();
    } else if (win && (atDock || target || dockedEdge) && isOverlayVisible()) {
      showOverlayCard();
    }
    try {
      const overlay = { ...overlayCustomPosition, ...(notchDockedOnce && { notchDockedOnce: true }) };
      settings.save({ ...settings.get(), overlay });
    } catch (err) {
      // The card stays where it was dragged for this session.
      logger.warn(`could not save the overlay position: ${/** @type {Error} */ (err).message}`);
    }
  });

  // The floating card grows upward. At the notch, or docked at the top of the
  // screen, the top stays fixed instead with the controls.
  ipcMain.on(
    "overlay:resize",
    (_event, { height } = /** @type {IpcSendContract["overlay:resize"]["payload"]} */ ({})) => {
      const win = getOverlay();
      if (!win || typeof height !== "number") return;
      const { x: winX, y: winY, width: w, height: h } = currentBounds(win);
      const { workArea } = displayAt({ x: winX, y: winY });
      // Grow freely, but never taller than the work area leaves room for (with a
      // small bottom gap) — a runaway transcript shouldn't fill the whole screen.
      const floor = dockedEdge
        ? edgeMinHeight(dockedEdge)
        : dockedHeight
          ? dockedHeight + NOTCH_CONTROLS_HEIGHT
          : OVERLAY_HEIGHT;
      const cap = Math.max(floor, workArea.height - 48);
      const target = Math.max(floor, Math.min(Math.round(height), cap));
      if (target === h) return;
      if (dockedEdge) return moveOverlay(win, dockBounds(dockedEdge, target));
      // A press can be under way at the notch without having detached the bar.
      if (!dockedHeight && overlayDragOrigin?.held) return floatHeldCard(win, overlayDragOrigin, target);
      const nextY = dockedHeight ? winY : Math.max(workArea.y, winY + h - target);
      moveOverlay(win, { x: winX, y: nextY, width: w, height: target });
    }
  );
}

function clearOverlayReload() {
  if (overlayReloadTimer) clearTimeout(overlayReloadTimer);
  overlayReloadTimer = null;
  overlayReloadNow = null;
}

/**
 * @param {{onOverlayRendererGone?: () => void, onOverlayCrashLoop?: () => void}} [opts]
 *   `onOverlayRendererGone`: the overlay's renderer died, before it reloads.
 *   `onOverlayCrashLoop`: it kept dying, and the overlay stopped reloading it.
 *   Both are kept for every later overlay.
 */
function createOverlay({ onOverlayRendererGone, onOverlayCrashLoop } = {}) {
  if (onOverlayRendererGone) onRendererGoneHook = onOverlayRendererGone;
  if (onOverlayCrashLoop) onCrashLoopHook = onOverlayCrashLoop;
  if (alive(overlayWindow)) {
    // Someone wants the overlay now (a dictation, a retry): a reload waiting
    // out its backoff runs at once, and an overlay that gave up gets a fresh
    // window, with a fresh renderer and a fresh crash budget.
    if (overlayReloadNow) {
      overlayReloadNow();
      return overlayWindow;
    }
    // A window that went through a sleep/wake is replaced too, before this
    // take shows it (#353): the user's report is a card that no longer
    // appears after standby. Never while an update prompt holds it on screen.
    const stale = overlayStaleAfter && !overlayPinned;
    if (!overlayGaveUp && !stale) return overlayWindow;
    if (overlayGaveUp) logger.warn("overlay: replacing the window whose renderer kept crashing");
    else logger.info(`overlay: replacing the window after ${overlayStaleAfter}`);
    overlayWakeCheck = overlayGaveUp ? null : overlayStaleAfter;
    if (overlayHideTimer) {
      // The old card's fade-out must not hide the new window.
      clearTimeout(overlayHideTimer);
      overlayHideTimer = null;
    }
    clearOverlayReload();
    overlayRendererReloading = false;
    pendingOverlayStatus = null;
    const dead = overlayWindow;
    if (overlayWakeCheck) logWindowState(dead, `overlay before the ${overlayWakeCheck} replacement`);
    overlayWindow = null;
    dead.destroy();
  }
  overlayStaleAfter = null;
  overlayGaveUp = false;
  overlayCrashes = [];
  overlayNotch = null;
  taskbar = null;
  dockedEdge = null;
  dockedHeight = 0;
  overlayDragOrigin = null;
  overlayRequestedBounds = null;
  restoreOverlayPosition();
  const { x, y } = overlayPosition();
  overlayWindow = createAppWindow("overlay", {
    ...nonActivating(),
    // Let this frameless panel reach the menu bar. AppKit otherwise
    // constrains its top edge to the work area on a visible resize.
    ...(process.platform === "darwin" && { enableLargerThanScreen: true, roundedCorners: false }),
    width: OVERLAY_WIDTH,
    height: OVERLAY_HEIGHT,
    x,
    y,
    show: false,
    frame: false,
    transparent: true,
    // Must be resizable so the live transcript can grow the window via setBounds:
    // macOS ignores programmatic height changes on a non-resizable window.
    // Windows doesn't, and would put resize handles inside the window's edges,
    // which on a docked card are the card itself.
    resizable: process.platform !== "win32",
    movable: false,
    minimizable: false,
    maximizable: false,
    closable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    // Never steal keyboard focus from the app the user is dictating into. On
    // macOS that also takes nonActivating() (above): without it a click on the
    // card still activates Earheart.
    focusable: false,
    // A focusable:false window shown with showInactive() is never the active
    // window, so on macOS its mouse-downs are swallowed to (try to) activate it
    // instead of reaching the page — leaving Stop/Cancel and drag dead until some
    // later event jostled the window. acceptFirstMouse delivers that first click
    // straight to the web contents, so the controls work the moment it appears.
    acceptFirstMouse: true,
    hasShadow: false,
    webPreferences: { backgroundThrottling: false },
  });
  overlayWindow.setAlwaysOnTop(true, "screen-saver");
  // macOS/Linux only — documented as a no-op on Windows, where a window's virtual
  // desktop is fixed at creation and there is no public API to pin it to all of
  // them; showOverlay() re-asserts topmost there instead, see raiseWithinTopmostBand.
  //
  // Deliberately left on Electron's default path, which also transforms the process
  // to a UIElementApplication. Necessary but not sufficient: rejoinActiveSpace()
  // re-asserts the bit on every show and depends on this call having stayed on that
  // path — see there for why once at launch is not enough.
  overlayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  loadPage(overlayWindow, "overlay", "overlay.html");
  const win = overlayWindow;
  const stopWatching = watchNotch(screen, (notch) => {
    const hadNotch = !!overlayNotch;
    overlayNotch = notch;
    if ((!notch && !hadNotch) || !isOverlayVisible()) return;
    if (!overlayCustomPosition && !overlayPinned) {
      // A press that hasn't detached the bar belongs to the old display.
      overlayDragOrigin = null;
      placeOverlay(win);
    } else {
      settleOnEdges(win); // clear of the camera
    }
    showOverlayCard();
  });
  // Reports null too, e.g. for a taskbar that hides itself. A dock still has
  // the new work area and colours to follow then.
  const stopTaskbar = watchTaskbar(electron, win, (next) => {
    taskbar = next;
    settleOnEdges(win);
  });
  // The taskbar check only watches the primary display, and takes a while.
  const onDisplays = () => settleOnEdges(win);
  /** @type {NodeJS.EventEmitter} */
  const displays = screen;
  if (canDockToEdges()) for (const event of DISPLAY_EVENTS) displays.on(event, onDisplays);
  // On Windows watchTaskbar() reports these, once Explorer has settled.
  const followsTheme = canDockToEdges() && process.platform !== "win32";
  if (followsTheme) nativeTheme.on("updated", onDisplays);
  // The listeners of this window's reload in progress. A renderer that dies
  // mid-reload reports neither the reload's finish nor its failure, so the
  // next death lets go of them before they fire on some later load.
  let dropReloadListeners = () => {};
  win.webContents.on("render-process-gone", () => {
    if (win !== overlayWindow) return; // a replaced window's last gasp
    abandonDrag(); // the dying page cannot send its drag-end
    dropReloadListeners();
    // The renderer owns the microphone and recording state; release the
    // pipeline's session before reloading into a fresh renderer. The callback
    // can report the loss through sendToOverlay(), but the old renderer is
    // already dead, so hold that status until the replacement has loaded.
    overlayRendererReloading = true;
    pendingOverlayStatus = null;
    clearOverlayReload();
    const now = Date.now();
    overlayCrashes = overlayCrashes.filter((at) => now - at < OVERLAY_CRASH_WINDOW_MS);
    overlayCrashes.push(now);
    onRendererGoneHook?.();
    if (!alive(win)) return;
    const crashes = overlayCrashes.length;
    if (crashes > OVERLAY_MAX_RELOADS) {
      // Give up. Nothing will load, so no error card is held for it.
      overlayGaveUp = true;
      overlayRendererReloading = false;
      pendingOverlayStatus = null;
      logger.error(
        `overlay renderer died ${crashes} times within ${OVERLAY_CRASH_WINDOW_MS / 1000} s; not reloading it again`
      );
      try {
        onCrashLoopHook?.();
      } catch (err) {
        logger.warn("overlay crash-loop hook failed:", err);
      }
      return;
    }
    // Exactly one of these settles the reload; each lets go of the other. A
    // reload that fails must clear the flag too, or every later error card
    // would be held for a load that never comes.
    const loaded = () => {
      win.webContents.removeListener("did-fail-load", failed);
      overlayRendererReloading = false;
      if (!pendingOverlayStatus) return;
      const { channel, payload } = pendingOverlayStatus;
      pendingOverlayStatus = null;
      // The new page starts hidden and floating, even if the native panel
      // is still up at the notch. Restore its layout before the error.
      if (isOverlayVisible()) showOverlayCard();
      if (alive(win)) win.webContents.send(channel, payload);
    };
    const failed = () => {
      win.webContents.removeListener("did-finish-load", loaded);
      overlayRendererReloading = false;
      pendingOverlayStatus = null;
    };
    const reload = () => {
      clearOverlayReload();
      if (!alive(win) || win !== overlayWindow) return;
      win.webContents.once("did-finish-load", loaded);
      win.webContents.once("did-fail-load", failed);
      dropReloadListeners = () => {
        win.webContents.removeListener("did-finish-load", loaded);
        win.webContents.removeListener("did-fail-load", failed);
      };
      win.webContents.reload();
    };
    if (crashes === 1) {
      reload();
      return;
    }
    const delay = OVERLAY_RELOAD_BASE_MS * 2 ** (crashes - 1);
    logger.warn(
      `overlay renderer died ${crashes} times within ${OVERLAY_CRASH_WINDOW_MS / 1000} s; reloading in ${delay} ms`
    );
    overlayReloadNow = reload;
    overlayReloadTimer = setTimeout(reload, delay);
    overlayReloadTimer.unref?.();
  });
  overlayWindow.on("closed", () => {
    if (stopWatching) stopWatching();
    stopTaskbar?.();
    for (const event of DISPLAY_EVENTS) displays.removeListener(event, onDisplays);
    nativeTheme.removeListener("updated", onDisplays);
    if (win !== overlayWindow) return; // replaced: the state is the new window's
    clearOverlayReload();
    overlayRendererReloading = false;
    pendingOverlayStatus = null;
    overlayStaleAfter = null;
    overlayWakeCheck = null;
    clearWakeTimer();
    overlayWindow = null;
  });
  return overlayWindow;
}

function getOverlay() {
  return alive(overlayWindow) ? overlayWindow : null;
}

// The overlay is closable: false, which makes app.quit() silently abort on
// Windows (electron#5891): quit tries to close every window and the overlay
// refuses. destroy() bypasses the closable check; call this from before-quit.
function destroyOverlay() {
  clearOverlayReload();
  clearWakeTimer();
  if (overlayHideTimer) {
    clearTimeout(overlayHideTimer);
    overlayHideTimer = null;
  }
  if (alive(overlayWindow)) overlayWindow.destroy();
  overlayWindow = null;
}

// On Windows, "always on top" is a *band* (HWND_TOPMOST), not a single bit: every
// window that enters that band is inserted above the ones already in it. Our card
// spends most of its life hidden, and showInactive() deliberately doesn't activate
// it — so anything that went topmost while we were hidden (a media popup, a call
// window, a launcher, a game bar) stays above us when we come back, and the card
// paints underneath it. Clicks meant for Stop/Cancel then land on that other
// window, which is why the buttons feel dead while the card is plainly visible.
// Windows-only: macOS and Linux honour the level set at creation.
/** @param {Electron.BrowserWindow} win */
function raiseWithinTopmostBand(win) {
  if (process.platform !== "win32") return;
  if (!win.isAlwaysOnTop()) {
    // Reordering within the band is expected; losing the style itself is not, and
    // means something cleared it out from under us. Worth knowing about.
    logger.warn("overlay lost its always-on-top style; re-applying");
  }
  // HWND_NOTOPMOST then HWND_TOPMOST: leaving the band and re-entering is what
  // puts us back on top of it. moveTop() alone only reorders within the band and
  // is not always honoured for a window shown inactive.
  win.setAlwaysOnTop(false);
  win.setAlwaysOnTop(true, "screen-saver");
  win.moveTop();
}

// Re-assert visibility on every Space each time the overlay is shown on macOS.
// The launch-time assertion may not stick because of window realization timing
// or later activation-policy drift; it is not otherwise verified or repaired.
//
// skipTransformProcessType avoids Electron's default transform between
// UIElementApplication and ForegroundApplication, which briefly hides the window
// and Dock on every call. createOverlay() runs that transform once at launch.
// This assumes the process is still a UIElementApplication at dictation time;
// the launch-time transform does not prove the policy has not drifted. If the
// macOS verification run shows a Dock icon during dictation, drop the flag and
// accept the flicker so the transform can restore the policy.
//
// Windows documents this API as a no-op. The darwin guard also keeps it off
// Linux, where the creation-time call has been sufficient.
const ALL_SPACES = { visibleOnFullScreen: true, skipTransformProcessType: true };

// Re-asserted before every show. A window whose Space membership the window
// server stopped honouring is not repaired here: a wake replaces the window
// instead (replaceOverlayAfterWake, createOverlay).
/** @param {Electron.BrowserWindow} win */
function rejoinActiveSpace(win) {
  if (process.platform !== "darwin") return;
  const wasJoined = win.isVisibleOnAllWorkspaces();
  win.setVisibleOnAllWorkspaces(true, ALL_SPACES);
  if (!wasJoined) {
    // The bit was lost after creation. Report what re-applying achieved, not just
    // that we tried: a read-back that still says false means the set itself didn't
    // take, which is a different bug from the bit having been cleared under us.
    logger.warn(
      `overlay had lost its all-Spaces collection behaviour; re-applied (now ${win.isVisibleOnAllWorkspaces()})`
    );
  }
}

// Called by main/wake.js on powerMonitor resume / unlock-screen (macOS only).
// After standby the card can stop appearing (#353, reported again with the
// notch dock on): the take runs and the start cue plays, but nothing is on
// screen. The window may be on a stale Space, at a stale notch position, or
// no longer painting; a fresh window resets all three, so the stale one is
// replaced.
//
// Idle with the card hidden: replaced OVERLAY_WAKE_REPLACE_MS after the wake,
// off the hotkey path, so the page load and the notch probe are done before
// the next take. A later unlock-screen replaces it again. During a dictation
// (deferOnly), or with the card on screen or pinned, no window call is made
// at the wake: the replacement runs OVERLAY_WAKE_REPLACE_MS after the card
// next fades out with the pipeline idle (hideOverlay), so the take after that
// finds the notch measured too. A take that starts first replaces it in its
// createOverlay(), before its record:start, while the old renderer holds no
// microphone.
//
// Unverified on macOS: written on Linux, where none of this runs.
/**
 * @param {string} reason the wake event (resume, unlock-screen)
 * @param {{deferOnly?: boolean, isBusy?: () => boolean}} [opts] deferOnly: a
 *   dictation was in progress at the wake; isBusy: the pipeline's live check
 */
function replaceOverlayAfterWake(reason, { deferOnly = false, isBusy } = {}) {
  if (process.platform !== "darwin") return false;
  overlayStaleAfter = reason;
  if (isBusy) overlayBusy = isBusy;
  clearWakeTimer();
  if (deferOnly) {
    logger.info(`wake (${reason}): a dictation is in progress; the overlay window will be replaced after it`);
    return true;
  }
  logger.info(`wake (${reason}): the overlay window will be replaced`);
  armWakeReplace();
  return true;
}

function armWakeReplace() {
  clearWakeTimer();
  overlayWakeTimer = setTimeout(replaceStaleOverlay, OVERLAY_WAKE_REPLACE_MS);
  overlayWakeTimer.unref?.();
}

function clearWakeTimer() {
  if (!overlayWakeTimer) return;
  clearTimeout(overlayWakeTimer);
  overlayWakeTimer = null;
}

// The timed half of replaceOverlayAfterWake. A take that started meanwhile
// already replaced it (the flag is gone); a card on screen keeps it until it
// fades out again (hideOverlay re-arms). Hidden with the pipeline still busy
// (a voice command processing after its card hid), wait another round.
function replaceStaleOverlay() {
  overlayWakeTimer = null;
  const win = getOverlay();
  if (!overlayStaleAfter || !win || overlayPinned || win.isVisible()) return;
  if (overlayBusy()) {
    armWakeReplace();
    return;
  }
  createOverlay();
}

/**
 * @param {Electron.BrowserWindow} win
 * @param {string} what
 */
function logWindowState(win, what) {
  const [x, y] = win.getPosition();
  const [width, height] = win.getSize();
  const fact = {
    requested: overlayRequestedBounds,
    actual: { x, y, width, height },
    visible: win.isVisible(),
    allSpaces: win.isVisibleOnAllWorkspaces(),
    primary: screen.getPrimaryDisplay().bounds,
    notch: overlayNotch,
  };
  logger.info(`${what}: ${JSON.stringify(fact)}`);
}

// The first show after a wake replacement: log what the window server reports,
// so the next report says whether the card was placed, shown and joined.
/** @param {Electron.BrowserWindow} win */
function logWakeShow(win) {
  if (!overlayWakeCheck) return;
  const reason = overlayWakeCheck;
  overlayWakeCheck = null;
  logWindowState(win, `overlay shown after the ${reason} replacement`);
}

function showOverlay() {
  const win = getOverlay();
  if (!win) return;
  if (overlayHideTimer) {
    // A fade-out is in flight; this show supersedes it.
    clearTimeout(overlayHideTimer);
    overlayHideTimer = null;
  }
  // Reset to the base size before showing. The renderer re-reports its
  // height as the new transcript fills in.
  placeOverlay(win);
  // Before the window is ordered in, not after: a window that isn't all-Spaces at
  // the moment it's shown goes to the Space it remembers, and re-asserting
  // afterwards is at best a visible jump off the Space the user is looking at.
  rejoinActiveSpace(win);
  win.showInactive();
  // Transparent, frameless windows don't begin hit-testing mouse input until
  // their bounds actually change *while visible*. The setBounds above runs while
  // the window is hidden and resolves to the same base size, so it's a no-op for
  // hit-testing — which is why Stop/Cancel and drag were dead until the live
  // transcript first grew the window (the first real on-screen resize). Nudge the
  // height by a pixel and back to force that geometry update now, so the controls
  // work the moment the overlay appears. This is the cross-platform half of the
  // fix; macOS additionally needs acceptFirstMouse (set on the window) because an
  // inactive window there swallows the first click regardless of hit-testing.
  // Not with setSize, which can't shrink a window that isn't resizable. Shrink a
  // dock, so it never reaches past its edge.
  const bounds = currentBounds(win);
  win.setBounds({ ...bounds, height: bounds.height + (dockedEdge ? -1 : 1) });
  win.setBounds(bounds);
  // Only now that the window is actually on screen: re-entering the topmost band
  // puts the card above whatever went topmost while it was hidden.
  raiseWithinTopmostBand(win);
  showOverlayCard();
  logWakeShow(win);
}

// While pinned (an update prompt is showing on the card) hide requests are
// dropped: the pipeline's post-dictation auto-hide must not take the prompt
// down with it. Whoever unpins is responsible for hiding when appropriate.
/** @param {unknown} pinned */
function setOverlayPinned(pinned) {
  overlayPinned = Boolean(pinned);
  // An attached update can outlive the take indefinitely. Give the user
  // back the menu bar while that prompt waits for a decision. A bar already
  // pulled off its dock stays in the user's hand, but can't dock for now.
  if (!overlayPinned || !alive(overlayWindow) || !isOverlayVisible()) return;
  if (dockedHeight || dockedEdge) {
    abandonDrag();
    placeOverlay(overlayWindow);
    showOverlayCard();
  } else if (overlayDragOrigin && aim(overlayDragOrigin)) showOverlayCard();
}

// "Visible" for the update prompt's purposes: a card mid fade-out counts as
// hidden, so a prompt arriving during the fade re-shows the window cleanly
// instead of attaching to a disappearing card.
function isOverlayVisible() {
  const win = getOverlay();
  return Boolean(win?.isVisible() && !overlayHideTimer);
}

function hideOverlay() {
  if (overlayPinned) return;
  const win = getOverlay();
  if (!win?.isVisible() || overlayHideTimer) return;
  abandonDrag();
  // Let the card fade out before the window actually disappears.
  win.webContents.send("overlay:hide");
  overlayHideTimer = setTimeout(() => {
    overlayHideTimer = null;
    const w = getOverlay();
    if (w?.isVisible()) w.hide();
    // A wake during the take that just ended left the window stale: replace
    // it now, off the next take's hotkey path (replaceOverlayAfterWake).
    if (overlayStaleAfter) armWakeReplace();
  }, OVERLAY_FADE_MS);
}

/**
 * A main → page push, typed from the IPC contract (types/ipc-contract.d.ts),
 * the one the pages' `earheart.on` is typed from: the channel's payload, or
 * none for a channel that carries none.
 *
 * @typedef {<C extends IpcEventChannel>(channel: C, ...payload: IpcArgsOf<IpcEventContract[C]>) => void} EventSender
 */

/** @type {EventSender} */
function sendToOverlay(channel, payload) {
  if (
    overlayRendererReloading &&
    channel === "pipeline:status" &&
    /** @type {IpcPipelineStatus} */ (payload)?.status === "error"
  ) {
    pendingOverlayStatus = { channel, payload };
    return;
  }
  const win = getOverlay();
  if (win) win.webContents.send(channel, payload);
}

// A hidden palette reserves its lifecycle before loading. Only its controller
// may show it after checking the pipeline again.
function createPaletteWindow() {
  paletteWindow = createFormWindow("palette", {
    width: 620,
    height: 600,
    minWidth: 420,
    minHeight: 360,
    title: t("window.palette.title"),
    show: false,
  });
  const win = paletteWindow;
  win.on("closed", () => {
    if (paletteWindow === win) paletteWindow = null;
  });
  return win;
}
/** @param {Electron.BrowserWindow} win */
function loadPalette(win) {
  return win.loadFile(path.join(RENDERER, "palette.html"));
}
/** @param {Electron.WebContents} sender */
function paletteCaller(sender) {
  return alive(settingsWindow) && settingsWindow.webContents === sender;
}
function capturePaletteCaller() {
  const win = BrowserWindow.getFocusedWindow();
  return [settingsWindow, wizardWindow, correctionWindow].includes(win) ? win : null;
}
/** @param {Electron.BrowserWindow | null | undefined} win */
function restorePaletteCaller(win) {
  // Chromium retains the focused control in the existing document. For an
  // external caller, leave foreground restoration to the window manager.
  if (alive(win)) bringForward(win);
}

/**
 * @param {{fromWizard?: boolean, section?: string, model?: boolean, query?: string, entryId?: string}} [opts]
 *   where to land: a Settings section, and for history a search and an entry
 */
function openSettings({ fromWizard = false, section, model = false, query: historyQuery, entryId } = {}) {
  const destination = [
    "general",
    "live",
    "sound",
    "stt",
    "cleanup",
    "words",
    "snippets",
    "history",
    "usage",
    "advanced",
  ].includes(/** @type {string} */ (section))
    ? section
    : undefined;
  const historyDestination =
    destination === "history" && typeof historyQuery === "string"
      ? { query: historyQuery.slice(0, 200), ...(typeof entryId === "string" ? { entryId } : {}) }
      : {};
  const navigation = { fromWizard, section: destination, model: !!model, ...historyDestination };
  const query = {
    ...historyDestination,
    ...(fromWizard ? { wizard: "1" } : {}),
    ...(destination ? { section: destination, ...(model ? { model: "1" } : {}) } : {}),
  };
  /** @param {Electron.BrowserWindow} win */
  const load = (win) => loadPage(win, "settings", "settings.html", Object.keys(query).length ? { query } : undefined);
  if (alive(settingsWindow)) {
    if (fromWizard || destination) {
      const target = settingsWindow;
      const send = () => {
        if (alive(target) && settingsWindow === target) target.webContents.send("settings:navigate", navigation);
      };
      // did-finish-load can already have fired while the page still reports
      // loading. did-stop-loading marks the end of that same loading state.
      if (target.webContents.isLoading()) target.webContents.once("did-stop-loading", send);
      else send();
    }
    return bringForward(settingsWindow);
  }
  settingsWindow = createFormWindow("settings", {
    // Index rail (180px) + the content column (max-width 620px in
    // settings.css) with its side padding; wide enough that grid-2 fields
    // stay comfortable. Widened with the rail when the index gained its
    // section glyphs, so the content column stayed where it was.
    width: 772,
    // The panel is one continuous scroll; this shows the whole General
    // section (the most-visited controls) without scrolling.
    height: 780,
    minWidth: 560,
    minHeight: 480,
    title: t("window.settings.title"),
  });
  load(settingsWindow);
  settingsDirty = false;
  afterSettingsClose = null;
  const win = settingsWindow;
  win.on("close", (event) => {
    if (!requestSettingsClose()) event.preventDefault();
  });
  // A page that reloads or dies has no change pending any more.
  // Upcast to the EventEmitter it is: WebContents' typed overloads can't take
  // a loop variable that is one of two event names.
  for (const gone of ["did-navigate", "render-process-gone"]) {
    /** @type {NodeJS.EventEmitter} */ (win.webContents).on(gone, () => {
      if (settingsWindow !== win) return;
      settingsDirty = false;
      // A quit waiting on a page that died can't get its answer: go on.
      if (gone === "render-process-gone" && afterSettingsClose) giveUpOnSettings("its page crashed");
    });
  }
  // A hung page can't send what it has pending either.
  win.on("unresponsive", () => {
    if (settingsWindow === win && afterSettingsClose) giveUpOnSettings("its page stopped responding");
  });
  win.on("closed", () => {
    if (settingsWindow !== win) return;
    clearSettingsAnswerTimer();
    settingsWindow = null;
    settingsDirty = false;
    const onClosed = afterSettingsClose;
    afterSettingsClose = null;
    onClosed?.();
  });
  return settingsWindow;
}

// The Settings page reports whether a change of its is still to apply. While
// a close is held, the page reporting nothing pending is its answer: what it
// had is saved, so the window closes and the waiting quit or install goes on.
/**
 * @param {Electron.WebContents} sender
 * @param {unknown} dirty the page's report, unvalidated
 */
function setSettingsDirty(sender, dirty) {
  if (!isSettingsSender(sender)) return;
  settingsDirty = dirty === true;
  if (!settingsDirty && afterSettingsClose && alive(settingsWindow)) {
    clearSettingsAnswerTimer();
    settingsWindow.close();
  }
}

// How long a held quit or update install waits for the Settings page to send
// what it has pending. A live page does at once (a save takes a moment); one
// that doesn't is hung (or its renderer is wedged), and a quit must not wait
// on it forever.
const SETTINGS_ANSWER_MS = 10000;

function clearSettingsAnswerTimer() {
  if (settingsAnswerTimer) clearTimeout(settingsAnswerTimer);
  settingsAnswerTimer = null;
}

// Close Settings without its page and let the waiting quit go on. The change
// it had pending is lost; that is logged. destroy() skips the "close" handler;
// "closed" runs the waiting `onClosed`.
/** @param {string} why */
function giveUpOnSettings(why) {
  clearSettingsAnswerTimer();
  if (!alive(settingsWindow)) return;
  logger.warn(`Settings didn't send its pending change (${why}); closing it, the change is lost`);
  settingsDirty = false;
  settingsWindow.destroy();
}

// True when Settings may close now. A plain close (the window's X) always
// may: the page sends a change still waiting as it unloads (beforeunload in
// renderer/settings.js). A quit or an update install (`onClosed`) can't rely
// on that message landing before the app goes, so while the page has a change
// pending it is asked to send it first (settings:close-request) and this
// returns false; once the page reports nothing pending the window closes and
// `onClosed` runs.
//
// A quit or install doesn't wait on a page that can't answer: a crashed one
// holds nothing, and one that dies, stops responding, or hasn't finished
// within SETTINGS_ANSWER_MS is closed without it (giveUpOnSettings).
/** @param {{onClosed?: () => void}} [opts] */
function requestSettingsClose({ onClosed } = {}) {
  if (!alive(settingsWindow) || !settingsDirty || typeof onClosed !== "function") return true;
  if (settingsWindow.webContents.isCrashed?.()) {
    settingsDirty = false;
    return true;
  }
  afterSettingsClose = onClosed;
  clearSettingsAnswerTimer();
  settingsAnswerTimer = setTimeout(() => {
    settingsAnswerTimer = null;
    if (afterSettingsClose) giveUpOnSettings("no answer in time");
  }, SETTINGS_ANSWER_MS);
  settingsWindow.webContents.send("settings:close-request");
  return false;
}

// Reopening keeps the current draft, even if a new dictation has arrived.
/** @param {{text?: unknown} | null} [entry] the History entry to correct */
function openCorrection(entry = null) {
  if (alive(correctionWindow)) {
    if (entry?.text && entry.text !== correctionText) {
      correctionWindow.webContents.send("correction:notice", t("correction.busy"));
    }
    return bringForward(correctionWindow);
  }
  correctionText = typeof entry?.text === "string" ? entry.text : "";
  correctionDirty = false;
  correctionWindow = createFormWindow("correction", {
    width: 720,
    height: 780,
    minWidth: 520,
    minHeight: 600,
    title: t("window.correction.title"),
  });
  loadPage(correctionWindow, "correction", "correction.html");
  correctionWindow.on("close", (event) => {
    if (!confirmCorrectionClose()) event.preventDefault();
  });
  correctionWindow.on("closed", () => {
    correctionWindow = null;
    correctionText = "";
    correctionDirty = false;
  });
  return correctionWindow;
}

/**
 * @param {Electron.WebContents} sender
 * @param {unknown} dirty the page's report, unvalidated
 */
function setCorrectionDirty(sender, dirty) {
  if (alive(correctionWindow) && sender === correctionWindow.webContents) correctionDirty = dirty === true;
}

// Also checked before quitting, before main destroys the recording overlay.
function confirmCorrectionClose() {
  if (!alive(correctionWindow) || !correctionDirty) return true;
  try {
    const choice = dialog.showMessageBoxSync(correctionWindow, {
      type: "question",
      buttons: [t("correction.discard.keep"), t("correction.discard.discard")],
      defaultId: 0,
      cancelId: 0,
      message: t("correction.discard.message"),
      detail: t("correction.discard.detail"),
    });
    if (choice !== 1) return false;
    correctionDirty = false;
    return true;
  } catch (err) {
    logger.warn(`could not confirm closing the correction: ${/** @type {Error} */ (err).message}`);
    return false;
  }
}

function getCorrectionText() {
  return correctionText;
}
function closeCorrection() {
  if (alive(correctionWindow)) correctionWindow.close();
}
// Close the correction editor without asking, its draft dropped: only for a
// quit that must not be cancelled (an update installer already running, which
// on Windows closes the app anyway). The draft was asked about right before
// the hand-off (updates.js confirmHandoff), so only edits since are lost.
function discardCorrection() {
  if (!alive(correctionWindow)) return;
  if (correctionDirty) logger.warn("closing the correction editor for an update install; unsaved edits are lost");
  correctionDirty = false;
  correctionWindow.close();
}

// The voice command card (#344): input, spoken instruction, result and the
// Apply / Copy / Cancel controls. Like the overlay it never takes keyboard
// focus (focusable: false, shown inactive), because Apply pastes into whatever
// window has the keyboard — if the card held it, the paste would land in the
// card. The command session also checks the focused window right before it
// pastes, so a card that did end up focused fails safe to Copy.
const COMMAND_WIDTH = 540;
const COMMAND_HEIGHT = 520;

/** @param {{onClosed?: () => void}} [opts] called once the card's window has closed */
function openCommand({ onClosed } = {}) {
  if (alive(commandWindow)) {
    if (!commandWindow.isVisible()) commandWindow.showInactive();
    return commandWindow;
  }
  const { workArea } = screen.getPrimaryDisplay();
  commandWindow = createAppWindow("command", {
    ...nonActivating(),
    width: COMMAND_WIDTH,
    height: COMMAND_HEIGHT,
    x: Math.round(workArea.x + (workArea.width - COMMAND_WIDTH) / 2),
    y: Math.round(workArea.y + Math.max(40, (workArea.height - COMMAND_HEIGHT) / 3)),
    show: false,
    frame: false,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: false,
    acceptFirstMouse: true,
    backgroundColor: inkColor(),
    webPreferences: { backgroundThrottling: false },
  });
  commandWindow.setAlwaysOnTop(true, "screen-saver");
  loadPage(commandWindow, "command", "command.html");
  commandWindow.once("ready-to-show", () => {
    if (alive(commandWindow)) commandWindow.showInactive();
  });
  const win = commandWindow;
  win.on("closed", () => {
    if (commandWindow === win) commandWindow = null;
    onClosed?.();
  });
  return win;
}

// Sender identity for IPC handlers: the web contents of that role's window.
/** @param {Electron.WebContents} sender */
function isSettingsSender(sender) {
  return alive(settingsWindow) && sender === settingsWindow.webContents;
}

function closeCommand() {
  if (alive(commandWindow)) commandWindow.destroy();
  commandWindow = null;
}

/** @type {EventSender} */
function sendToCommand(channel, payload) {
  if (alive(commandWindow)) commandWindow.webContents.send(channel, payload);
}

// True when `sender` (an IPC event's webContents) is the command card's own
// page: the role check every command:* handler makes (main/commands/ipc.js).
/** @param {Electron.WebContents} sender */
function isCommandSender(sender) {
  return alive(commandWindow) && sender === commandWindow.webContents;
}

const WIZARD_WIDTH = 700;
const WIZARD_HEIGHT = 680;
const WIZARD_MARGIN = 12;

// Keep a small margin around the frame, including on scaled laptop screens.
/** @param {Electron.Rectangle} area */
function wizardLimits(area) {
  return {
    width: Math.max(1, area.width - 2 * WIZARD_MARGIN),
    height: Math.max(1, area.height - 2 * WIZARD_MARGIN),
  };
}

/** @param {Electron.BrowserWindow} win */
function watchWizardSize(win) {
  let contentHeight = 0;
  let manual = false;
  function fit() {
    if (!contentHeight || manual || win.isMaximized() || win.isMinimized() || win.isFullScreen()) return;
    if (process.platform === "win32" && win.isSnapped()) return;
    const bounds = win.getBounds();
    const { workArea } = screen.getDisplayMatching(bounds);
    const limit = wizardLimits(workArea);
    // The renderer measures CSS pixels. Electron places the native frame in
    // display-independent units, including the OS title bar and borders.
    const frame = bounds.height - win.getContentBounds().height;
    const needed = Math.ceil(contentHeight * win.webContents.getZoomFactor());
    const height = Math.min(limit.height, Math.max(WIZARD_HEIGHT, needed) + frame);
    const width = Math.min(limit.width, bounds.width);
    // A move to a smaller display can put the old minimum above the cap.
    const [minWidth, minHeight] = win.getMinimumSize();
    if (minWidth > limit.width || minHeight > limit.height) {
      win.setMinimumSize(Math.min(minWidth, limit.width), Math.min(minHeight, limit.height));
    }
    // Fractional display scaling can round a native resize by one DIP.
    if (Math.abs(height - bounds.height) <= 1 && width === bounds.width) return;
    const centered = bounds.y + Math.floor(bounds.height / 2) - Math.floor(height / 2);
    const y = workArea.y + WIZARD_MARGIN;
    const x = workArea.x + WIZARD_MARGIN;
    win.setBounds({
      width,
      height,
      x: Math.max(x, Math.min(bounds.x, x + limit.width - width)),
      y: Math.max(y, Math.min(centered, y + limit.height - height)),
    });
  }
  // will-resize is a user gesture, never our own setBounds. Leave the
  // user's chosen height alone for the rest of this wizard session.
  win.on("will-resize", (_event, bounds) => {
    if (bounds.height !== win.getBounds().height) manual = true;
  });
  win.on("moved", fit);
  win.on("restore", fit);
  win.on("unmaximize", fit);
  win.on("leave-full-screen", fit);
  screen.on("display-metrics-changed", fit);
  win.once("closed", () => {
    screen.removeListener("display-metrics-changed", fit);
    if (wizardWindow === win) {
      fitWizard = null;
      wizardWindow = null;
    }
  });
  /** @param {number} height */
  return (height) => {
    contentHeight = height;
    fit();
  };
}

function openWizard() {
  if (alive(wizardWindow)) return bringForward(wizardWindow);
  const limit = wizardLimits(screen.getPrimaryDisplay().workArea);
  wizardWindow = createFormWindow("wizard", {
    width: Math.min(WIZARD_WIDTH, limit.width),
    height: Math.min(WIZARD_HEIGHT, limit.height),
    minWidth: Math.min(560, limit.width),
    minHeight: Math.min(560, limit.height),
    title: t("window.wizard.title"),
  });
  fitWizard = watchWizardSize(wizardWindow);
  loadPage(wizardWindow, "wizard", "wizard.html");
  return wizardWindow;
}

// Never let a shortcut pressed inside setup paste a take into a different app.
function handleWizardShortcut(toggle = false) {
  if (!alive(wizardWindow) || !wizardWindow.isFocused()) return false;
  wizardWindow.webContents.send("wizard:toggle", toggle);
  return true;
}

function closeWizard() {
  if (alive(wizardWindow)) wizardWindow.close();
}

function closeSettings() {
  if (alive(settingsWindow)) settingsWindow.close();
}

/** @type {EventSender} */
function sendToSettings(channel, payload) {
  if (alive(settingsWindow)) settingsWindow.webContents.send(channel, payload);
}

// Send to the Settings and wizard windows only — for payloads that carry the
// full settings (API keys included), which the overlay has no use for.
/** @type {EventSender} */
function sendToForms(channel, payload) {
  for (const win of [settingsWindow, wizardWindow]) {
    if (alive(win)) win.webContents.send(channel, payload);
  }
}

// Send to every live window. Used for events both the wizard and Settings care
// about (e.g. model download progress) so whichever is open stays in sync.
/** @type {EventSender} */
function broadcast(channel, payload) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (alive(win)) win.webContents.send(channel, payload);
  }
}

// Re-title the open framed windows after a UI-language change (#349). The
// pages translate themselves; only the native title bar is main's.
function retitle() {
  /** @type {[Electron.BrowserWindow | null, string][]} */
  const titles = [
    [settingsWindow, "window.settings.title"],
    [wizardWindow, "window.wizard.title"],
    [correctionWindow, "window.correction.title"],
    [paletteWindow, "window.palette.title"],
  ];
  for (const [win, key] of titles) {
    if (alive(win)) win.setTitle(t(key));
  }
}

// Repaint the framed windows' native background in the current palette. The
// pages re-theme themselves (prefers-color-scheme); this keeps the window
// behind them — visible while resizing — from showing the old ink.
function refreshInk() {
  const ink = inkColor();
  for (const win of [settingsWindow, wizardWindow, correctionWindow, paletteWindow, commandWindow]) {
    if (win && !win.isDestroyed()) win.setBackgroundColor(ink);
  }
}

module.exports = {
  init,
  INK_COLORS,
  inkColor,
  refreshInk,
  createOverlay,
  destroyOverlay,
  showOverlay,
  replaceOverlayAfterWake,
  hideOverlay,
  setOverlayPinned,
  isOverlayVisible,
  sendToOverlay,
  handleWizardShortcut,
  isWizardOpen: () => alive(wizardWindow),
  createPaletteWindow,
  loadPalette,
  paletteCaller,
  capturePaletteCaller,
  restorePaletteCaller,
  openSettings,
  openCorrection,
  getCorrectionText,
  setCorrectionDirty,
  confirmCorrectionClose,
  setSettingsDirty,
  requestSettingsClose,
  SETTINGS_ANSWER_MS,
  closeCorrection,
  discardCorrection,
  isSettingsSender,
  openCommand,
  closeCommand,
  sendToCommand,
  isCommandSender,
  sendToSettings,
  sendToForms,
  retitle,
  broadcast,
  openWizard,
  closeWizard,
  closeSettings,
};
