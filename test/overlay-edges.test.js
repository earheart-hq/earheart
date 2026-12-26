const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  EDGES,
  nearestEdge,
  isNearEdge,
  isEdgeReserved,
  edgeMinHeight,
  alongEdge,
  edgeBounds,
} = require("../main/overlay-edges");

const area = (x, y, width, height) => ({ x, y, width, height });
const card = (x, y) => area(x, y, 500, 95);
const bare = (bounds, scaleFactor = 1) => ({ bounds, workArea: bounds, scaleFactor });
const gaps = (dock, { x, y, width, height }) => ({
  bottom: y + height - dock.y - dock.height,
  top: dock.y - y,
  left: dock.x - x,
  right: x + width - dock.x - dock.width,
});

function onPlatform(t, platform) {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: platform });
  t.after(() => Object.defineProperty(process, "platform", original));
}

test("the nearest edge within reach is the target, and in a corner the one pushed into most", () => {
  const screen = area(0, 0, 1920, 1080);
  assert.equal(nearestEdge(card(700, 400), screen), null);
  assert.equal(nearestEdge(card(17, 400), screen), null);
  assert.equal(nearestEdge(card(16, 400), screen), "left");
  assert.equal(nearestEdge(card(1404, 400), screen), "right");
  assert.equal(nearestEdge(card(700, 16), screen), "top");
  assert.equal(nearestEdge(card(700, 969), screen), "bottom");
  assert.equal(nearestEdge(card(-200, 400), screen), "left", "the pointer goes on past the window");
  assert.equal(nearestEdge(card(-200, -40), screen), "left");
  assert.equal(nearestEdge(card(-20, -40), screen), "top");
  assert.ok(isNearEdge("top", card(-200, -40), screen), "but a card docked there stays at the top");
});

test("an edge counts as reserved with a taskbar showing, not with a hidden one's sliver", () => {
  const bounds = area(0, 0, 1536, 864);
  const reserved = (workArea) => EDGES.filter((edge) => isEdgeReserved(edge, { bounds, workArea, scaleFactor: 1 }));
  assert.deepEqual(reserved(bounds), []);
  assert.deepEqual(reserved(area(0, 0, 1536, 862)), []);
  assert.deepEqual(reserved(area(0, 0, 1536, 816)), ["bottom"]);
  assert.deepEqual(reserved(area(0, 48, 1536, 816)), ["top"]);
  assert.deepEqual(reserved(area(62, 0, 1474, 864)), ["left"]);
  assert.deepEqual(reserved(area(0, 0, 1474, 864)), ["right"]);
});

for (const [platform, strip] of [
  ["win32", 2],
  ["linux", 2],
  ["darwin", 0],
])
  test(`${platform}: every dock stays on its display and meets the work area, or stops ${strip}px from a bare edge`, (t) => {
    onPlatform(t, platform);
    // Bare, then a taskbar on each side, on a display left of and above the primary.
    const bounds = area(-1707, -200, 1707, 960);
    for (const workArea of [
      bounds,
      area(-1707, -200, 1707, 912),
      area(-1707, -152, 1707, 912),
      area(-1645, -200, 1645, 960),
      area(-1707, -200, 1645, 960),
    ]) {
      for (const edge of EDGES) {
        for (const along of [0, 0.31, 0.5, 1]) {
          for (const height of [edgeMinHeight(edge), 159, 400]) {
            const dock = edgeBounds(edge, along, height, { bounds, workArea, scaleFactor: 1 });
            assert.equal(dock.height, height);
            const inset = gaps(dock, workArea);
            assert.ok(Math.min(...Object.values(inset)) >= 0, `${edge} ${JSON.stringify(dock)}`);
            assert.equal(inset[edge], workArea === bounds ? strip : 0, edge);
          }
        }
      }
    }
  });

// Chromium turns DIPs into pixels with a rounded origin and a size rounded
// outward, and a display's pixels into DIPs the same way
// (ui/display/win/screen_win.cc).
test("the hidden taskbar's strip stays reachable in real pixels at every scale and height", (t) => {
  onPlatform(t, "win32");
  const panels = [
    [1366, 768],
    [1920, 1080],
    [1920, 1200],
    [2256, 1504],
    [2560, 1440],
    [2560, 1600],
    [2880, 1800],
    [3840, 2160],
  ];
  for (const scale of [1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 3]) {
    const start = (at, origin, pixel) => pixel + Math.round((at - origin) * scale);
    const end = (at, size, origin, pixel) =>
      start(at, origin, pixel) + Math.ceil((at + size) * scale) - Math.floor(at * scale);
    for (const [width, height] of panels) {
      // The primary display, then others beside, above and below it.
      for (const [px, py] of [
        [0, 0],
        [1366, 0],
        [1920, 217],
        [-2560, -1441],
        [2257, 1503],
      ]) {
        const [x, y] = [Math.floor(px / scale), Math.floor(py / scale)];
        const bounds = area(x, y, Math.ceil((px + width) / scale) - x, Math.ceil((py + height) / scale) - y);
        const display = bare(bounds, scale);
        for (let tall = 50; tall <= 200; tall++) {
          const dock = (edge) => edgeBounds(edge, 0.5, tall, display);
          const [top, left, bottom, right] = ["top", "left", "bottom", "right"].map(dock);
          for (const [edge, pixels] of [
            ["top", start(top.y, y, py) - py],
            ["left", start(left.x, x, px) - px],
            ["bottom", py + height - end(bottom.y, tall, y, py)],
            ["right", px + width - end(right.x, right.width, x, px)],
          ]) {
            const where = `${edge} of ${width}x${height} at ${px},${py} and ${scale}: ${pixels}px free`;
            assert.ok(pixels >= 1 && pixels <= 5 * scale, where);
          }
        }
      }
    }
  }
});

test("a dock keeps its place along the edge, and its middle, at another resolution", () => {
  const before = area(0, 0, 1536, 816);
  const after = area(0, 0, 1920, 1032);
  const middle = (dock) => dock.x + dock.width / 2;
  const centered = alongEdge("bottom", card(540, 700), bare(before));
  assert.equal(centered, 0.5, "aimed at the middle");
  assert.equal(middle(edgeBounds("bottom", centered, 50, bare(after))), 960);
  const quarter = alongEdge("bottom", card(134, 700), bare(before));
  assert.equal(middle(edgeBounds("bottom", quarter, 50, bare(before))), 384);
  assert.equal(middle(edgeBounds("bottom", quarter, 50, bare(after))), 480);
  assert.equal(alongEdge("top", card(-900, 0), bare(before)), 0);
  assert.equal(alongEdge("left", card(0, 900), bare(before)), 1);
});

test("the middle of an edge is the taskbar's, whatever else reserves space", () => {
  // Another app's bar on the left, and the taskbar at the bottom.
  const display = { bounds: area(0, 0, 1920, 1080), workArea: area(300, 0, 1620, 1032), scaleFactor: 1 };
  for (const edge of ["bottom", "top"]) {
    const dock = edgeBounds(edge, 0.5, 50, display);
    assert.equal(dock.x + dock.width / 2, 960);
    assert.equal(alongEdge(edge, card(720, 500), display), 0.5);
  }
});

test("a growing dock never moves its keys, wherever it was dropped", () => {
  const display = bare(area(0, 0, 1536, 864));
  for (const edge of EDGES) {
    for (let along = 0; along <= 1; along += 0.02) {
      const keys = (height) => {
        const dock = edgeBounds(edge, along, height, display);
        return edge === "top" ? dock.y : dock.y + dock.height;
      };
      // Three lines of words and the destination: the most shown while speaking.
      assert.equal(keys(edgeMinHeight(edge) + 114), keys(edgeMinHeight(edge)), `${edge} at ${along}`);
    }
  }
});
