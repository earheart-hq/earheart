// The main-side check every IPC handler makes (main/ipc-guard.js): the sender
// must be the top frame of a window main created, of a role preload.js lets
// use the channel, still showing that role's own page; and the payload must
// have the shape its handler reads (main/ipc-payloads.js).

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const { pathToFileURL } = require("node:url");

const { guardIpc, registerWindow, NOT_ALLOWED, INVALID } = require("../main/ipc-guard");
const { ROLES, PAGES, rolesFor } = require("../main/ipc-roles");
const { PAYLOADS, validPayload } = require("../main/ipc-payloads");
const { windowContents, eventFrom, pageUrl } = require("./helpers/ipc-sender");

const ROOT = path.join(__dirname, "..");
const PRELOAD = path.join(ROOT, "preload.js");

// A fake ipcMain that keeps the (guarded) listener for each channel.
function fakeIpcMain() {
  const handlers = {};
  const listeners = {};
  return {
    handlers,
    listeners,
    handle: (channel, fn) => {
      handlers[channel] = fn;
    },
    on: (channel, fn) => {
      listeners[channel] = fn;
    },
  };
}

// --- The role table is preload's allowlist -----------------------------------

// Run the real preload.js for `role` against a fake electron and return the
// bridge it exposes.
function bridgeFor(role) {
  let bridge = null;
  const electron = {
    contextBridge: {
      exposeInMainWorld: (key, api) => {
        if (key === "earheart") bridge = api;
      },
    },
    ipcRenderer: { on() {}, removeListener() {}, send() {}, invoke: async () => {} },
  };
  const realLoad = Module._load;
  const realArgv = process.argv;
  Module._load = function (request, ...rest) {
    return request === "electron" ? electron : realLoad.call(this, request, ...rest);
  };
  process.argv = ["electron", `--earheart-role=${role}`];
  delete require.cache[PRELOAD];
  try {
    require(PRELOAD);
  } finally {
    Module._load = realLoad;
    process.argv = realArgv;
    delete require.cache[PRELOAD];
  }
  return bridge;
}

function readAll(dir) {
  let out = "";
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out += readAll(p);
    else if (entry.name.endsWith(".js")) out += `${fs.readFileSync(p, "utf8")}\n`;
  }
  return out;
}

// Every channel-shaped literal in the preload or main, tried against each
// bridge. Digits too: "i18n:get".
const UNIVERSE = new Set(
  [...(fs.readFileSync(PRELOAD, "utf8") + readAll(path.join(ROOT, "main"))).matchAll(/"([a-z0-9]+:[a-z-]+)"/g)].map(
    (m) => m[1]
  )
);

function allowedBy(bridge, method) {
  return [...UNIVERSE]
    .filter((channel) => {
      try {
        const result = bridge[method](channel, () => {});
        result?.catch?.(() => {});
        return true;
      } catch {
        return false;
      }
    })
    .sort();
}

test("main's role table names exactly the roles preload knows", () => {
  for (const role of Object.keys(ROLES)) assert.ok(bridgeFor(role), role);
  const preload = fs.readFileSync(PRELOAD, "utf8");
  // The ROLES object's top-level keys (two-space indented).
  const block = preload.replace(/\r\n/g, "\n").match(/const ROLES = \{([\s\S]*?)\n\};/)[1];
  const preloadRoles = [...block.matchAll(/^ {2}([a-z]+): \{/gm)].map((m) => m[1]).sort();
  assert.deepStrictEqual(Object.keys(ROLES).sort(), preloadRoles);
  assert.deepStrictEqual(Object.keys(PAGES).sort(), preloadRoles);
});

for (const role of Object.keys(ROLES)) {
  test(`the ${role} window's SEND and INVOKE channels are the same in main and preload`, () => {
    const bridge = bridgeFor(role);
    assert.deepStrictEqual([...ROLES[role].SEND].sort(), allowedBy(bridge, "send"), `${role} SEND`);
    assert.deepStrictEqual([...ROLES[role].INVOKE].sort(), allowedBy(bridge, "invoke"), `${role} INVOKE`);
  });
}

test("each role's page exists", () => {
  for (const page of Object.values(PAGES)) assert.ok(fs.existsSync(path.join(ROOT, "renderer", page)), page);
});

// --- The sender check --------------------------------------------------------

function guardedHandler(channel, fn = () => "ran") {
  const ipc = fakeIpcMain();
  guardIpc(ipc).handle(channel, fn);
  return ipc.handlers[channel];
}

test("an invoke from an allowed window reaches the handler", async () => {
  const handler = guardedHandler("settings:get");
  assert.strictEqual(await handler(eventFrom("settings")), "ran");
  assert.strictEqual(await handler(eventFrom("wizard")), "ran");
});

test("an invoke from a window whose role may not use the channel is refused", async () => {
  let ran = 0;
  const handler = guardedHandler("settings:save", () => ran++);
  for (const role of ["overlay", "correction", "palette", "command"]) {
    assert.deepStrictEqual(await handler(eventFrom(role), { settings: {} }), NOT_ALLOWED, role);
  }
  // The overlay renders live transcript text: it can't read history or settings.
  for (const channel of ["history:search", "settings:get", "logs:open", "models:download"]) {
    assert.deepStrictEqual(await guardedHandler(channel, () => ran++)(eventFrom("overlay")), NOT_ALLOWED, channel);
  }
  assert.strictEqual(ran, 0);
});

test("an invoke from a window main didn't create, or no window, is refused", async () => {
  let ran = 0;
  const handler = guardedHandler("history:clear", () => ran++);
  const stranger = { mainFrame: { url: pageUrl("settings"), processId: 1, routingId: 9999 } };
  assert.deepStrictEqual(await handler({ sender: stranger, senderFrame: stranger.mainFrame }), NOT_ALLOWED);
  assert.deepStrictEqual(await handler({}), NOT_ALLOWED);
  assert.deepStrictEqual(await handler(undefined), NOT_ALLOWED);
  const gone = windowContents("settings", { isDestroyed: () => true });
  assert.deepStrictEqual(await handler({ sender: gone, senderFrame: gone.mainFrame }), NOT_ALLOWED);
  assert.strictEqual(ran, 0);
});

test("an invoke from a frame inside an allowed window is refused", async () => {
  let ran = 0;
  const handler = guardedHandler("history:clear", () => ran++);
  const contents = windowContents("settings", {});
  const subframe = { url: pageUrl("settings"), parent: contents.mainFrame, processId: 2, routingId: 7 };
  assert.deepStrictEqual(await handler({ sender: contents, senderFrame: subframe }), NOT_ALLOWED);
  // Null once the frame navigated away or was destroyed.
  assert.deepStrictEqual(await handler({ sender: contents, senderFrame: null }), NOT_ALLOWED);
  assert.strictEqual(ran, 0);
});

test("an invoke from an allowed window showing a foreign page is refused", async () => {
  let ran = 0;
  const handler = guardedHandler("history:clear", () => ran++);
  const foreign = [
    "https://example.com/settings.html",
    "file:///tmp/settings.html",
    pageUrl("overlay"), // another role's page in the Settings window
    pathToFileURL(path.join(ROOT, "renderer", "..", "README.md")).href,
    "data:text/html,<p>hi</p>",
    "about:blank",
    "not a url",
  ];
  for (const url of foreign) {
    const contents = windowContents("settings", { mainFrame: { url, parent: null, processId: 1, routingId: 4242 } });
    assert.deepStrictEqual(await handler({ sender: contents, senderFrame: contents.mainFrame }), NOT_ALLOWED, url);
  }
  assert.strictEqual(ran, 0);
  // Its own page with a query (Settings opens on ?section=…) is fine.
  const own = windowContents("settings", {
    mainFrame: { url: `${pageUrl("settings")}?section=history&query=x`, parent: null, processId: 1, routingId: 4243 },
  });
  await handler({ sender: own, senderFrame: own.mainFrame });
  assert.strictEqual(ran, 1);
});

test("a send from a window that may not use the channel is dropped, not thrown", () => {
  const ipc = fakeIpcMain();
  const seen = [];
  guardIpc(ipc).on("overlay:drag", (_event, payload) => seen.push(payload));
  ipc.listeners["overlay:drag"](eventFrom("settings"), { x: 1, y: 2 });
  ipc.listeners["overlay:drag"]({}, { x: 1, y: 2 });
  ipc.listeners["overlay:drag"](eventFrom("overlay"), { x: 3, y: 4 });
  assert.deepStrictEqual(seen, [{ x: 3, y: 4 }]);
});

test("registering a channel no window may use fails at once", () => {
  const ipc = guardIpc(fakeIpcMain());
  assert.throws(() => ipc.handle("settings:nuke", () => {}), /settings:nuke/);
  assert.throws(() => ipc.on("settings:get", () => {}), /settings:get/, "an INVOKE channel is not a SEND one");
});

test("guarding is idempotent and registerWindow refuses an unknown role", () => {
  const raw = fakeIpcMain();
  const once = guardIpc(raw);
  assert.strictEqual(guardIpc(raw), once);
  assert.strictEqual(guardIpc(once), once);
  assert.throws(() => registerWindow({}, "devtools"), /unknown window role/);
});

// --- Payload validation ------------------------------------------------------

const wav = new ArrayBuffer(48);
// One well-formed payload per validated channel, as its renderer sends it.
const VALID = {
  "audio:captured": { sid: 3, wav },
  "audio:partial": { sid: 3, seq: 0, final: true, fromSample: 0, hasSpeech: true, wav },
  "record:capture": { sid: 3, live: true },
  "record:cancelled": { sid: 3 },
  "record:error": { sid: 3, message: "Microphone unavailable" },
  "pipeline:cancel": { dismiss: true },
  "overlay:drag-start": { x: 10, y: 20 },
  "overlay:drag": { x: 10.5, y: -20 },
  "overlay:drag-end": { cancelled: false },
  "overlay:resize": { height: 140 },
  "mics:classes": { wait: 5000 },
  "mics:seen": {
    devices: [
      { deviceId: "default", label: "Default - USB Mic", groupId: "g" },
      { deviceId: "a", label: "" },
    ],
  },
  "settings:save": { settings: { hotkey: "F9" }, baseline: {}, clearKeys: ["stt"] },
  "wizard:resize": { height: 750 },
  "wizard:practice": new Float32Array([0.1]),
  "wizard:exit": { section: "stt" },
  "wizard:complete": { settings: { hotkey: "F9" }, baseline: {} },
  "cleanup:prompt-offer": { decision: "keep" },
  "stt:test": { engine: "remote", baseUrl: "http://127.0.0.1:8484/v1" },
  "cleanup:test": { engine: "builtin" },
  "models:list-remote": { section: "cleanup", baseUrl: "http://127.0.0.1:11434/v1" },
  "models:hf-variants": { kind: "stt", url: "owner/repo" },
  "models:browse-hf": { kind: "cleanup" },
  "models:add-custom": { kind: "cleanup", url: "owner/repo", variant: "Q4_K_M" },
  "models:remove-custom": { modelId: "hf-owner-repo" },
  "models:download": { kind: "stt", modelId: "parakeet", owner: "uuid", join: true },
  "models:cancel": { kind: "stt", modelId: "parakeet" },
  "models:remove": { kind: "cleanup", modelId: "gemma" },
};

// Payloads that used to throw inside a handler or reach Electron as garbage.
const MALFORMED = {
  "audio:captured": [null, { sid: 3, wav: "RIFF" }, { sid: "3", wav }],
  "audio:partial": [
    null,
    { sid: 3, seq: NaN, final: true, fromSample: 0, wav },
    { sid: 3, seq: 0, final: "yes", fromSample: 0, wav },
  ],
  "record:capture": [null, { sid: 3, live: "true" }],
  "record:cancelled": [null, 5],
  "record:error": [null, { sid: 3, message: { toString: null } }],
  "pipeline:cancel": [null, { dismiss: "yes" }],
  "overlay:drag-start": [null, { x: NaN, y: 0 }, { x: "1", y: 2 }],
  "overlay:drag": [null, { x: Infinity, y: 0 }],
  "overlay:drag-end": [null, {}, { cancelled: "yes" }],
  "overlay:resize": [null, { height: NaN }, { height: "200" }],
  "mics:classes": [null, { wait: "forever" }],
  "mics:seen": [
    null,
    {},
    { devices: "usb" },
    { devices: [{ deviceId: 1, label: "Mic" }] },
    { devices: Array.from({ length: 65 }, (_, i) => ({ deviceId: String(i), label: "" })) },
  ],
  "settings:save": [
    null,
    undefined,
    "save",
    { settings: null },
    { settings: [] },
    { settings: {}, clearKeys: "stt" },
    { settings: {}, baseline: [] },
  ],
  "wizard:resize": [null, {}, { height: -5 }, { height: NaN }, { height: "640" }],
  "wizard:practice": [null, [], new Float32Array(), new Float32Array(480001)],
  "wizard:exit": [null, { section: 4 }],
  "wizard:complete": [
    null,
    { settings: {}, action: "wrong" },
    { settings: "x" },
    { settings: {}, clearKeys: ["stt"] },
    { settings: {}, clearKeys: [] },
  ],
  "cleanup:prompt-offer": [null, {}, { decision: 1 }],
  "stt:test": [null, "http://x"],
  "cleanup:test": [null, []],
  "models:list-remote": [null, { section: 5 }],
  "models:hf-variants": [null, { kind: "stt" }],
  "models:browse-hf": [null],
  "models:add-custom": [null, { kind: "stt", url: 5 }],
  "models:remove-custom": [null, {}, { modelId: ["a"] }],
  "models:download": [null, { kind: "stt" }, { kind: "stt", modelId: "m", join: "yes" }],
  "models:cancel": [null, { kind: "stt", modelId: 7 }],
  "models:remove": [null, { modelId: "m" }],
};

test("every validated channel has well-formed and malformed examples here", () => {
  assert.deepStrictEqual(Object.keys(VALID).sort(), Object.keys(PAYLOADS).sort());
  assert.deepStrictEqual(Object.keys(MALFORMED).sort(), Object.keys(PAYLOADS).sort());
});

for (const channel of Object.keys(PAYLOADS)) {
  test(`${channel}: a malformed payload is refused before the handler runs`, async () => {
    const kind = rolesFor("INVOKE", channel).length ? "INVOKE" : "SEND";
    const role = rolesFor(kind, channel)[0];
    assert.strictEqual(validPayload(channel, VALID[channel]), true, "the well-formed example passes");
    const ipc = fakeIpcMain();
    const seen = [];
    const fn = (_event, payload) => {
      seen.push(payload);
      return "ran";
    };
    if (kind === "INVOKE") guardIpc(ipc).handle(channel, fn);
    else guardIpc(ipc).on(channel, fn);
    const call = (payload) => (kind === "INVOKE" ? ipc.handlers : ipc.listeners)[channel](eventFrom(role), payload);
    for (const bad of MALFORMED[channel]) {
      if (kind === "INVOKE") assert.deepStrictEqual(await call(bad), INVALID, JSON.stringify(bad));
      else assert.doesNotThrow(() => call(bad));
    }
    assert.deepStrictEqual(seen, [], "no malformed payload reached the handler");
    await call(VALID[channel]);
    assert.deepStrictEqual(seen, [VALID[channel]]);
  });
}

// --- Every handler goes through the guard -------------------------------------

// The source of every main/ file that registers an IPC handler.
function sources(dir = path.join(ROOT, "main")) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(p);
    return entry.name.endsWith(".js") ? [[path.relative(ROOT, p), fs.readFileSync(p, "utf8")]] : [];
  });
}

test("every file that registers an IPC handler registers it on a guarded ipcMain", () => {
  const registering = sources().filter(
    ([file, src]) => file !== path.join("main", "ipc-guard.js") && /\bipcMain\.(handle|on|once)\(/.test(src)
  );
  assert.ok(registering.length >= 10, `expected the handler modules, found ${registering.length}`);
  for (const [file, src] of registering) {
    assert.match(src, /const ipcMain = (?:require\("[^"]+"\)\.)?guardIpc\(/, `${file} should register on guardIpc(…)`);
    assert.doesNotMatch(
      src,
      /\{[^}]*\bipcMain\b[^}:]*\}\s*=\s*require\("electron"\)/,
      `${file} takes the raw ipcMain from electron`
    );
  }
  // Nothing registers through another name for the raw object.
  for (const [file, src] of sources()) {
    assert.doesNotMatch(src, /\.ipcMain\.(handle|on|once)\(/, `${file} registers on a raw ipcMain`);
  }
});

// Every `new BrowserWindow(` in `files` ([path, source] pairs) that isn't the
// one inside windows.js's createAppWindow: a window built anywhere else would
// skip the factory's role, preload and navigation guard.
function strayWindows(files) {
  const stray = [];
  for (const [file, src] of files) {
    const factory =
      file === path.join("main", "windows.js") ? /\nfunction createAppWindow\([\s\S]*?\n\}\r?\n/.exec(src) : null;
    for (const m of src.matchAll(/\bnew\s+(?:[\w$]+\.)*BrowserWindow\s*\(/g)) {
      const inFactory = factory && m.index > factory.index && m.index < factory.index + factory[0].length;
      if (!inFactory) stray.push(`${file}@${m.index}`);
    }
  }
  return stray;
}

// That each window is registered with its role is exercised on the real
// openers in windows.test.js (and that each role is one the preload knows);
// this sweep of all of main/ and the preload keeps any new window on that path.
test("every window main creates is built by the one factory, createAppWindow", () => {
  const files = [...sources(), [path.relative(ROOT, PRELOAD), fs.readFileSync(PRELOAD, "utf8")]];
  const built = files.flatMap(([file, src]) => (/\bnew\s+(?:[\w$]+\.)*BrowserWindow\s*\(/.test(src) ? [file] : []));
  assert.deepStrictEqual(built, [path.join("main", "windows.js")], "only windows.js constructs windows");
  assert.deepStrictEqual(strayWindows(files), [], "every window goes through createAppWindow");
  // The sweep itself: a window built in another file, or beside the factory
  // in windows.js, is caught, whatever the constructor is reached through.
  const factory = "function createAppWindow(role) {\n  return new BrowserWindow({});\n}\n";
  assert.deepStrictEqual(
    strayWindows([
      [path.join("main", "windows.js"), `const a = 1;\n${factory}const b = new BrowserWindow({});\n`],
      [path.join("main", "tray.js"), "const w = new electron.BrowserWindow ({ show: false });"],
      [path.join("main", "commands", "dialog.js"), "const w = new BrowserWindow({});"],
    ]).map((s) => s.split("@")[0]),
    [path.join("main", "windows.js"), path.join("main", "tray.js"), path.join("main", "commands", "dialog.js")]
  );
});
