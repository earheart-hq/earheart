const { test } = require("node:test");
const { setImmediate: nextTurn } = require("node:timers/promises");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createPalette } = require("../main/palette");
function fixture() {
  let idle = true,
    resolveLoad,
    copies = 0;
  const actions = {
    lastTranscript: () => "last",
    copyLast: async () => {
      copies++;
    },
    correctLast: () => {},
    checkUpdates: () => {},
    openLog: () => {},
  };
  const win = new EventEmitter();
  win.webContents = new EventEmitter();
  win.webContents.isDestroyed = () => false;
  win.isDestroyed = () => false;
  win.show = () => {
    win.shown = true;
  };
  win.focus = () => {};
  win.destroy = () => {
    win.emit("closed");
  };
  const entries = [{ id: "saved", text: "<img src=x onerror=alert(1)>", raw: "original" }];
  const destinations = [];
  const restored = [];
  const palette = createPalette({
    windows: {
      createPaletteWindow: () => win,
      loadPalette: () =>
        new Promise((r) => {
          resolveLoad = r;
        }),
      openSettings: (d) => destinations.push(d),
      capturePaletteCaller: () => "settings-caller",
      restorePaletteCaller: (caller) => restored.push(caller),
      paletteCaller: () => true,
    },
    pipeline: { isPaletteIdle: () => idle },
    history: {
      search: ({ limit }) => ({ entries: entries.slice(0, limit), total: entries.length }),
      list: () => entries,
      isValidId: (id) => typeof id === "string",
    },
    settings: { get: () => ({ history: { enabled: true } }) },
    actions,
  });
  return {
    palette,
    win,
    entries,
    destinations,
    restored,
    actions,
    copies: () => copies,
    busy: () => {
      idle = false;
    },
    loaded: async () => {
      resolveLoad();
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}
test("reserve singleton before load; close during load never shows", async () => {
  const f = fixture();
  f.palette.open();
  f.palette.open();
  assert.equal(f.palette.isOpen(), true);
  assert.equal(f.win.shown, undefined);
  assert.equal(f.palette.dismissForDictation(), true);
  await f.loaded();
  assert.equal(f.win.shown, undefined);
  assert.equal(f.palette.isOpen(), false);
});
test("busy refusal and recheck before asynchronous show", async () => {
  const f = fixture();
  f.palette.open();
  f.busy();
  await f.loaded();
  assert.equal(f.win.shown, undefined);
  assert.equal(f.palette.isOpen(), false);
  assert.equal(f.palette.open(), false);
});
test("sender, malformed query and unknown command are rejected", async () => {
  const f = fixture();
  f.palette.open();
  await f.loaded();
  assert.throws(() => f.palette.query({}, ""), /window/);
  assert.throws(() => f.palette.query(f.win.webContents, {}), /text/);
  assert.throws(() => f.palette.query(f.win.webContents, "x".repeat(201)), /200/);
  await assert.rejects(f.palette.execute(f.win.webContents, { id: "settings:save" }), /command/);
});
test("every search term must match the same command across label and keywords", async () => {
  const f = fixture();
  f.palette.open();
  await f.loaded();
  const matches = (query) =>
    f.palette
      .query(f.win.webContents, query)
      .items.filter((item) => item.id.startsWith("nav-"))
      .map((item) => item.id);
  assert.deepEqual(matches("  PREFERENCES   sOuNd  "), ["nav-sound"]);
  assert.deepEqual(matches("sound snippets"), []);
});
test("history is bounded, previews remain text and deletion is authoritative", async () => {
  const f = fixture();
  f.palette.open();
  await f.loaded();
  for (let i = 0; i < 20; i++) f.entries.push({ id: `older-${i}`, text: "older" });
  const results = f.palette.query(f.win.webContents, "");
  assert.equal(results.items.filter((item) => item.id === "history").length, 8);
  assert.equal(results.total, 21);
  assert.ok(results.items.some((i) => i.label.includes("<img")));
  f.entries.length = 0;
  await assert.rejects(f.palette.execute(f.win.webContents, { id: "history", entryId: "saved", query: "" }), /History/);
});
test("one session dispatches at most once, even with concurrent Enter and click", async () => {
  const f = fixture();
  f.palette.open();
  await f.loaded();
  await Promise.allSettled([
    f.palette.execute(f.win.webContents, { id: "copy" }),
    f.palette.execute(f.win.webContents, { id: "copy" }),
  ]);
  assert.equal(f.copies(), 1);
});
test("navigation carries query and entry; busy execution cannot dispatch", async () => {
  const f = fixture();
  f.palette.open();
  await f.loaded();
  await f.palette.execute(f.win.webContents, { id: "history", entryId: "saved", query: "original" });
  assert.deepEqual(f.destinations, [{ section: "history", query: "original", entryId: "saved" }]);
  const g = fixture();
  g.palette.open();
  await g.loaded();
  g.busy();
  await assert.rejects(g.palette.execute(g.win.webContents, { id: "copy" }), /dictation/);
  assert.equal(g.copies(), 0);
});
test("blur and renderer crash release the reservation", async () => {
  for (const event of ["blur", "render-process-gone"]) {
    const f = fixture();
    f.palette.open();
    await f.loaded();
    (event === "blur" ? f.win : f.win.webContents).emit(event);
    assert.equal(f.palette.isOpen(), false);
  }
});

test("failed load releases the reservation and allows a new open", async () => {
  let rejectLoad;
  const win = new EventEmitter();
  win.webContents = new EventEmitter();
  win.isDestroyed = () => false;
  win.destroy = () => win.emit("closed");
  const palette = createPalette({
    windows: {
      createPaletteWindow: () => win,
      loadPalette: () =>
        new Promise((_, reject) => {
          rejectLoad = reject;
        }),
    },
    pipeline: { isPaletteIdle: () => true },
  });
  palette.open();
  rejectLoad(new Error("load failed"));
  await nextTurn();
  assert.equal(palette.isOpen(), false);
  assert.equal(palette.open(), true);
  palette.close();
});

test("stale availability prevents copying; failed actions remain single-dispatch and blur-dismissable", async () => {
  const f = fixture();
  f.palette.open();
  await f.loaded();
  assert.equal(f.palette.query(f.win.webContents, "copy").items[0].disabled, false);
  f.actions.lastTranscript = () => null;
  await assert.rejects(f.palette.execute(f.win.webContents, { id: "copy" }), /No transcription/);
  assert.equal(f.copies(), 0);
  f.actions.lastTranscript = () => "retained text";
  f.actions.copyLast = async () => {
    throw new Error("clipboard unavailable");
  };
  await assert.rejects(f.palette.execute(f.win.webContents, { id: "copy" }), /clipboard unavailable/);
  await assert.rejects(f.palette.execute(f.win.webContents, { id: "copy" }), /already/);
  assert.equal(f.actions.lastTranscript(), "retained text");
  f.win.emit("blur");
  assert.equal(f.palette.isOpen(), false);
});
test("every Settings section openSettings accepts can be navigated to, Usage included", async () => {
  const f = fixture();
  f.palette.open();
  await f.loaded();
  await f.palette.execute(f.win.webContents, { id: "nav-usage" });
  assert.deepEqual(f.destinations, [{ section: "usage" }]);
});
test("navigation History and Open History preserve their distinct query semantics", async () => {
  for (const id of ["nav-history", "history-search"]) {
    const f = fixture();
    f.palette.open();
    await f.loaded();
    await f.palette.execute(f.win.webContents, { id, query: "history" });
    assert.deepEqual(
      f.destinations[0],
      id === "nav-history" ? { section: "history" } : { section: "history", query: "history" }
    );
  }
});

test("a delayed action never restores its caller after blur and still dispatches once", async () => {
  for (const blur of [false, true]) {
    const f = fixture();
    f.palette.open();
    await f.loaded();
    let finish,
      checks = 0;
    f.actions.checkUpdates = () => {
      checks++;
      return new Promise((resolve) => {
        finish = resolve;
      });
    };
    const pending = f.palette.execute(f.win.webContents, { id: "updates" });
    if (blur) f.win.emit("blur");
    await assert.rejects(f.palette.execute(f.win.webContents, { id: "updates" }), /already/);
    assert.equal(checks, 1);
    finish();
    await pending;
    assert.equal(f.palette.isOpen(), false);
    assert.deepEqual(f.restored, blur ? [] : ["settings-caller"]);
  }
});
test("Close cannot restore a caller after a pending command lost focus", async () => {
  const f = fixture();
  f.palette.open();
  await f.loaded();
  let finish;
  f.actions.checkUpdates = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const pending = f.palette.execute(f.win.webContents, { id: "updates" });
  f.win.emit("blur");
  f.palette.close(true);
  finish();
  await pending;
  assert.deepEqual(f.restored, []);
});

test("an action failing after blur releases its reservation without restoring focus", async () => {
  const f = fixture();
  f.palette.open();
  await f.loaded();
  let fail;
  f.actions.checkUpdates = () =>
    new Promise((_resolve, reject) => {
      fail = reject;
    });
  const pending = f.palette.execute(f.win.webContents, { id: "updates" });
  f.win.emit("blur");
  fail(new Error("offline"));
  await assert.rejects(pending, /offline/);
  assert.equal(f.palette.isOpen(), false);
  assert.deepEqual(f.restored, []);
});

// The palette page (renderer/palette.js) over a minimal DOM and a scripted bridge.
function palettePage(invoke, i18n = { t: require("../renderer/i18n").createTranslator().t, onChange: () => () => {} }) {
  const fs = require("node:fs");
  const vm = require("node:vm");
  const node = () => ({
    textContent: "",
    disabled: false,
    listeners: {},
    addEventListener(type, fn) {
      this.listeners[type] = fn;
    },
    setAttribute() {},
    removeAttribute() {},
    focus() {},
    replaceChildren() {},
    append() {},
    querySelectorAll: () => [],
  });
  const nodes = { search: node(), results: node(), status: node(), close: node() };
  const document = { ...node(), hidden: false, getElementById: (id) => nodes[id] ?? null, createElement: node };
  vm.runInNewContext(fs.readFileSync(require.resolve("../renderer/palette.js"), "utf8"), {
    document,
    earheart: { invoke },
    setInterval: () => 0,
    i18n,
  });
  return { nodes, document };
}

test("a refused palette close shows its error instead of doing nothing", async () => {
  const p = palettePage(async (channel) =>
    channel === "palette:query"
      ? { ok: true, items: [], notice: "" }
      : { ok: false, error: "Not available from this window" }
  );
  await nextTurn();
  await p.nodes.close.listeners.click();
  assert.equal(p.nodes.status.textContent, "Not available from this window");
  p.nodes.status.textContent = "";
  p.document.listeners.keydown({ key: "Escape", target: p.nodes.search, preventDefault() {} });
  await nextTurn();
  assert.equal(p.nodes.status.textContent, "Not available from this window");
});

// A rejected invoke (a handler that threw) carries Electron's "Error invoking
// remote method …" around the raw cause: the palette shows translated text
// instead, for its search, an action, and a close.
test("a rejected palette call shows translated text, never the raw rejection", async () => {
  const { i18nClient, rejection, leaksRaw } = require("./helpers/i18n-client");
  const i18n = i18nClient();
  const generic = i18n.t("error.generic");
  let failQuery = true;
  const p = palettePage(async (channel) => {
    if (channel === "palette:query" && !failQuery) {
      return { ok: true, items: [{ id: "updates", label: "Check for updates", group: "App" }], notice: "" };
    }
    throw rejection(channel);
  }, i18n);
  await nextTurn();
  assert.equal(p.nodes.status.textContent, generic);
  failQuery = false;
  p.nodes.search.listeners.input();
  await nextTurn();
  p.document.listeners.keydown({ key: "Enter", target: p.nodes.search, preventDefault() {} });
  await nextTurn();
  assert.ok(!leaksRaw(p.nodes.status.textContent), p.nodes.status.textContent);
  assert.equal(p.nodes.status.textContent, i18n.t("palette.executeFailed", { message: generic }));
  p.nodes.status.textContent = "";
  await p.nodes.close.listeners.click();
  assert.equal(p.nodes.status.textContent, generic);
});
