// main/dictation/overlay-bridge.js whenOverlayReady: when the overlay page can
// hear record:start. Driven against a fake webContents that emits the load
// events in the order real Electron does (scripts/overlay-crash-smoke.js
// checks that order on the real overlay):
//
//   a load that ends well:  did-finish-load (isLoading() still true), then
//                           did-stop-loading, in the same task
//   a load that fails:      did-fail-load, then did-stop-loading
//   a renderer that dies mid-load: did-stop-loading alone, then
//                           render-process-gone

const { test } = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");
const path = require("node:path");
const { withStubs } = require("./helpers/stub-modules");

const BRIDGE = require.resolve("../main/dictation/overlay-bridge");
const WINDOWS = path.join(__dirname, "..", "main", "windows.js");

const { whenOverlayReady } = withStubs({ [WINDOWS]: {} }, [BRIDGE], () => require(BRIDGE));

function fakeWindow({ loading }) {
  const contents = new EventEmitter();
  contents.loading = loading;
  contents.isLoading = () => contents.loading;
  const loadEvents = ["did-finish-load", "did-fail-load", "did-stop-loading"];
  contents.attached = () => loadEvents.reduce((n, event) => n + contents.listenerCount(event), 0);
  return { webContents: contents };
}

function watch(win) {
  const calls = [];
  whenOverlayReady(
    win,
    () => calls.push("ready"),
    () => calls.push("fail")
  );
  return calls;
}

test("whenOverlayReady: a page that is not loading is ready now", () => {
  const win = fakeWindow({ loading: false });
  assert.deepStrictEqual(watch(win), ["ready"]);
  assert.strictEqual(win.webContents.attached(), 0);
});

test("whenOverlayReady: a loading page is ready on did-finish-load, once, and lets go of its listeners", () => {
  const win = fakeWindow({ loading: true });
  const calls = watch(win);
  assert.deepStrictEqual(calls, []);
  win.webContents.emit("did-finish-load");
  win.webContents.loading = false;
  win.webContents.emit("did-stop-loading");
  assert.deepStrictEqual(calls, ["ready"]);
  assert.strictEqual(win.webContents.attached(), 0);
});

// Asked between did-finish-load and did-stop-loading (a caller resumed by the
// load itself), the page reports loading but its did-finish-load is past: the
// wait used to hang on it forever.
test("whenOverlayReady: asked after did-finish-load but before did-stop-loading, it is ready on did-stop-loading", () => {
  const win = fakeWindow({ loading: true });
  win.webContents.emit("did-finish-load"); // before anyone asked
  const calls = watch(win);
  win.webContents.loading = false;
  win.webContents.emit("did-stop-loading");
  assert.deepStrictEqual(calls, ["ready"]);
  assert.strictEqual(win.webContents.attached(), 0);
});

test("whenOverlayReady: a failed load fails, once, and the stop after it changes nothing", () => {
  const win = fakeWindow({ loading: true });
  const calls = watch(win);
  win.webContents.emit("did-fail-load", {}, -6, "ERR_FILE_NOT_FOUND", "file:///overlay.html", true);
  win.webContents.loading = false;
  win.webContents.emit("did-stop-loading");
  assert.deepStrictEqual(calls, ["fail"]);
  assert.strictEqual(win.webContents.attached(), 0);
});

// A renderer that dies mid-load settles nothing on its own. The wait ends at
// its did-stop-loading anyway (render-process-gone, right after, ends the take
// in the pipeline), and leaves no listener for the crash reload's load to fire.
test("whenOverlayReady: a renderer dying mid-load leaves no listener behind for the next load", () => {
  const win = fakeWindow({ loading: true });
  const calls = watch(win);
  win.webContents.loading = false;
  win.webContents.emit("did-stop-loading");
  win.webContents.emit("render-process-gone", {}, { reason: "crashed" });
  assert.strictEqual(win.webContents.attached(), 0, "nothing waits on the reload");
  win.webContents.emit("did-finish-load"); // the crash reload
  assert.ok(calls.length <= 1, `settled at most once: ${JSON.stringify(calls)}`);
});

// hideOverlaySoon: a pending hide is UI housekeeping, so it must not hold the
// process open by itself. Under Electron the app keeps running and the hide
// still fires; under plain Node (the unit suite) a ref'd 20 s hide kept
// test/pipeline.test.js alive ~20 s past its last test, which Node 22's
// per-file --test-timeout counts against the file.
test("hideOverlaySoon's timer does not keep the process alive, and still hides", async (t) => {
  const hidden = [];
  const windows = { hideOverlay: () => hidden.push("hide") };
  const { hideOverlaySoon } = withStubs({ [WINDOWS]: windows }, [BRIDGE], () => require(BRIDGE));
  const handles = [];
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (...args) => {
    const handle = realSetTimeout(...args);
    handles.push(handle);
    return handle;
  });
  hideOverlaySoon({ isCurrent: () => true, phase: () => "idle" }, 1, 5);
  t.mock.restoreAll();
  assert.strictEqual(handles.length, 1);
  assert.strictEqual(handles[0].hasRef(), false);
  // Keep the loop alive for this test while the unref'd hide comes due.
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepStrictEqual(hidden, ["hide"]);
});
