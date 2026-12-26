// Where the overlay docks: any edge of a display's work area. Pure geometry in
// DIPs, so main/windows.js keeps the window and drag state.
const { isWaylandSession } = require("./util/session");

/** @typedef {"bottom" | "top" | "left" | "right"} Edge */
/** @typedef {Pick<Electron.Display, "bounds" | "workArea" | "scaleFactor">} Screen */

/** @type {Edge[]} */
const EDGES = ["bottom", "top", "left", "right"];
const CARD_WIDTH = 406;
const CONTROLS_HEIGHT = 50;
const SHOULDER = 10; // the two curves that join the card to its edge (overlay.css)
const SNAP = 16; // how close to an edge a drag docks, or stays docked
const CENTER_SNAP = 32;
// A side dock grows upward. Card, shoulders, three lines of live words and the
// destination line take 184. Stay clear of the top so the keys never move.
const SIDE_ROOM = 200;
// A taskbar is at least this thick. Auto-hide reserves at most a sliver.
const TASKBAR_MIN = 20;
// What a hidden taskbar leaves on screen, in physical pixels at any scale. The
// pointer has to reach it to open the taskbar, and a window over it, even a
// transparent part, blocks that.
const REVEAL_STRIP = 2;

/** @param {Edge} edge */
const isSide = (edge) => edge === "left" || edge === "right";

// Wayland doesn't let an app place its own window. The demo scripts replace this.
const canDockToEdges = () => process.platform !== "linux" || !isWaylandSession();

/**
 * How far inside `outer` each edge of `inner` is, negative past it.
 * @param {Electron.Rectangle} inner
 * @param {Electron.Rectangle} outer
 * @returns {Record<Edge, number>}
 */
function insets(inner, outer) {
  return {
    bottom: outer.y + outer.height - inner.y - inner.height,
    top: inner.y - outer.y,
    left: inner.x - outer.x,
    right: outer.x + outer.width - inner.x - inner.width,
  };
}

/**
 * @param {Edge} edge
 * @param {Electron.Rectangle} card Where the pointer holds the base-height
 *   floating card. It may be past the edge, where the window itself stops.
 * @param {Electron.Rectangle} workArea
 */
function isNearEdge(edge, card, workArea) {
  return insets(card, workArea)[edge] <= SNAP;
}

/**
 * The edge a drop docks at: in a corner, the one the card is pushed into most.
 * @param {Electron.Rectangle} card As for isNearEdge.
 * @param {Electron.Rectangle} workArea
 * @returns {Edge | null}
 */
function nearestEdge(card, workArea) {
  const gaps = insets(card, workArea);
  const edge = EDGES.reduce((best, next) => (gaps[next] < gaps[best] ? next : best));
  return gaps[edge] <= SNAP ? edge : null;
}

/**
 * Is a taskbar, a menu bar, the Dock or another app's bar showing at this edge?
 * @param {Edge} edge
 * @param {Screen} display
 */
function isEdgeReserved(edge, { bounds, workArea }) {
  return insets(workArea, bounds)[edge] >= TASKBAR_MIN;
}

/**
 * Is it the Windows taskbar, whose colour and name a dock there takes? The demo
 * scripts replace this too.
 * @param {Edge} edge
 * @param {Screen} display
 */
const hasTaskbar = (edge, display) => process.platform === "win32" && isEdgeReserved(edge, display);

/** @param {Edge} edge */
function edgeMinHeight(edge) {
  return isSide(edge) ? CONTROLS_HEIGHT + SHOULDER * 2 : CONTROLS_HEIGHT;
}

/**
 * How far along the edge of the display the card is held, from 0 to 1. As a
 * fraction it survives a change of resolution. Taken of the whole display, it
 * stays put when a taskbar hides, and its middle is the taskbar's. Close to the
 * middle means the middle.
 * @param {Edge} edge
 * @param {Electron.Rectangle} card As for isNearEdge.
 * @param {Pick<Screen, "bounds">} display
 */
function alongEdge(edge, card, { bounds }) {
  const [center, from, length] = isSide(edge)
    ? [card.y + card.height - edgeMinHeight(edge) / 2, bounds.y, bounds.height]
    : [card.x + card.width / 2, bounds.x, bounds.width];
  if (Math.abs(center - from - length / 2) <= CENTER_SNAP) return 0.5;
  return Math.min(Math.max((center - from) / length, 0), 1);
}

// A display has one taskbar, or on most Linux desktops one panel. If none is
// showing, it may be hiding at any edge: stop short of its strip. Another app's
// bar looks the same as a taskbar here, so next to one a hidden taskbar gets no
// gap. Once scaled, Chromium rounds the far edges of a window outward, by more
// on a display that doesn't start at the origin. macOS opens a hidden Dock or
// menu bar from under a window too, so there the dock goes right to the edge.
/** @param {Screen} display */
function clearOfHiddenTaskbar(display) {
  const { bounds, workArea, scaleFactor = 1 } = display;
  if (process.platform === "darwin" || EDGES.some((edge) => isEdgeReserved(edge, display))) return workArea;
  const near = Math.ceil(REVEAL_STRIP / scaleFactor);
  const rounding = bounds.x || bounds.y ? 2 : 1;
  const far = scaleFactor === 1 ? near : near + rounding;
  const x = Math.max(workArea.x, bounds.x + near);
  const y = Math.max(workArea.y, bounds.y + near);
  return {
    x,
    y,
    width: Math.min(workArea.x + workArea.width, bounds.x + bounds.width - far) - x,
    height: Math.min(workArea.y + workArea.height, bounds.y + bounds.height - far) - y,
  };
}

/**
 * The docked window. Its controls stay put as `height` grows: a top dock
 * grows down, the others up.
 * @param {Edge} edge
 * @param {number} along From alongEdge.
 * @param {number} height
 * @param {Screen} display
 * @returns {Electron.Rectangle}
 */
function edgeBounds(edge, along, height, display) {
  const { bounds } = display;
  const area = clearOfHiddenTaskbar(display);
  const bottom = area.y + area.height;
  if (isSide(edge)) {
    const keys = Math.round(bounds.y + bounds.height * along + edgeMinHeight(edge) / 2);
    const floor = Math.min(Math.max(keys, area.y + SIDE_ROOM), bottom);
    return {
      x: edge === "left" ? area.x : area.x + area.width - CARD_WIDTH,
      y: Math.max(area.y, floor - height),
      width: CARD_WIDTH,
      height,
    };
  }
  const width = CARD_WIDTH + SHOULDER * 2;
  const x = Math.round(bounds.x + bounds.width * along - width / 2);
  return {
    x: Math.max(area.x, Math.min(x, area.x + area.width - width)),
    y: edge === "top" ? area.y : bottom - height,
    width,
    height,
  };
}

module.exports = {
  EDGES,
  canDockToEdges,
  isNearEdge,
  nearestEdge,
  isEdgeReserved,
  hasTaskbar,
  edgeMinHeight,
  alongEdge,
  edgeBounds,
};
