// The Stream Deck plugin (streamdeck/): its actions against the manifest and
// the flags main answers, finding the executable, and reading the status.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { EventEmitter } = require("node:events");

const ROOT = path.join(__dirname, "..");
const PLUGIN_DIR = path.join(ROOT, "streamdeck", "dev.cleanunicorn.earheart.sdPlugin");
const { PLUGIN_UUID, ACTIONS, actionFor, KEY_IMAGES, phaseLook } = require(path.join(PLUGIN_DIR, "bin", "actions"));
const launch = require(path.join(PLUGIN_DIR, "bin", "launch"));
const status = require(path.join(PLUGIN_DIR, "bin", "status"));

const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "manifest.json"), "utf8"));

test("the plugin folder is named after the manifest's UUID", () => {
  assert.equal(manifest.UUID, PLUGIN_UUID);
  assert.equal(path.basename(PLUGIN_DIR), `${PLUGIN_UUID}.sdPlugin`);
});

test("every action in the code is in the manifest, and nothing else", () => {
  assert.deepEqual(
    manifest.Actions.map((a) => a.UUID),
    ACTIONS.map((a) => a.uuid)
  );
  for (const a of ACTIONS) assert.ok(a.uuid.startsWith(`${PLUGIN_UUID}.`), a.uuid);
});

test("each action's flag is one main/main.js answers from a second instance", () => {
  const main = fs.readFileSync(path.join(ROOT, "main", "main.js"), "utf8");
  const body = main.slice(main.indexOf("function onSecondInstance"));
  const handled = new Set(
    [...body.slice(0, body.indexOf("\n}\n")).matchAll(/argv\.includes\("(--[a-z-]+)"\)/g)].map((m) => m[1])
  );
  for (const a of ACTIONS) assert.ok(handled.has(a.flag), `${a.flag} is not handled by onSecondInstance`);
});

test("each action has one state: phase keys change their image, not their state", () => {
  // setState only switches between two states, and a phase has three.
  for (const entry of manifest.Actions) assert.equal(entry.States.length, 1, entry.UUID);
});

test("every image the manifest names exists, as SVG or as PNG at 1x and 2x", () => {
  /** @type {string[]} */
  const images = [manifest.Icon, manifest.CategoryIcon];
  for (const a of manifest.Actions) {
    images.push(a.Icon);
    for (const s of a.States) images.push(s.Image);
  }
  // The plugin icon must be PNG.
  assert.ok(fs.existsSync(path.join(PLUGIN_DIR, `${manifest.Icon}.png`)));
  for (const image of images) {
    const base = path.join(PLUGIN_DIR, image);
    const ok = fs.existsSync(`${base}.svg`) || (fs.existsSync(`${base}.png`) && fs.existsSync(`${base}@2x.png`));
    assert.ok(ok, `missing ${path.relative(ROOT, base)}(.svg | .png + @2x.png)`);
  }
});

test("every key image the plugin switches to exists", () => {
  for (const name of Object.values(KEY_IMAGES)) {
    assert.ok(fs.existsSync(path.join(PLUGIN_DIR, `${name}.svg`)), name);
  }
});

test("the code and property inspector the manifest names exist", () => {
  assert.ok(fs.existsSync(path.join(PLUGIN_DIR, manifest.CodePath)));
  assert.ok(fs.existsSync(path.join(PLUGIN_DIR, manifest.PropertyInspectorPath)));
});

test("actionFor finds an action by UUID", () => {
  assert.equal(actionFor(`${PLUGIN_UUID}.toggle`)?.flag, "--toggle");
  assert.equal(actionFor("com.other.toggle"), undefined);
});

test("phaseLook maps the status to the key's image and title", () => {
  // Not running: say so on the key. Running: the user's own title (undefined).
  assert.deepEqual(phaseLook(status.NOT_RUNNING), { image: "idle", title: "Off" });
  assert.deepEqual(phaseLook({ running: true, phase: "idle", version: null }), { image: "idle", title: undefined });
  assert.deepEqual(phaseLook({ running: true, phase: "recording", version: null }), {
    image: "recording",
    title: undefined,
  });
  assert.deepEqual(phaseLook({ running: true, phase: "processing", version: null }), {
    image: "processing",
    title: undefined,
  });
});

test("default install locations per platform", () => {
  assert.deepEqual(launch.defaultCandidates({ platform: "darwin", home: "/Users/a", env: {} }), [
    "/Applications/Earheart.app/Contents/MacOS/Earheart",
    "/Users/a/Applications/Earheart.app/Contents/MacOS/Earheart",
  ]);
  assert.deepEqual(
    launch.defaultCandidates({
      platform: "win32",
      home: "C:\\Users\\a",
      env: { LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local", ProgramFiles: "C:\\Program Files" },
    }),
    ["C:\\Users\\a\\AppData\\Local\\Programs\\Earheart\\Earheart.exe", "C:\\Program Files\\Earheart\\Earheart.exe"]
  );
  assert.deepEqual(launch.defaultCandidates({ platform: "linux", home: "/home/a", env: {} }), [
    "/opt/Earheart/earheart",
    "/usr/bin/earheart",
  ]);
});

test("resolveExecutable prefers the configured path, then the first installed default", () => {
  const exists = (f) => f === "/b" || f === "/custom";
  assert.deepEqual(launch.resolveExecutable("", { candidates: ["/a", "/b"], exists }), { ok: true, file: "/b" });
  assert.deepEqual(launch.resolveExecutable(undefined, { candidates: ["/a"], exists }), {
    ok: false,
    reason: "not-found",
  });
  assert.deepEqual(launch.resolveExecutable("  /custom ", { candidates: ["/b"], exists }), {
    ok: true,
    file: "/custom",
  });
  // A configured path that is gone is reported, not silently replaced.
  assert.deepEqual(launch.resolveExecutable("/gone", { candidates: ["/b"], exists }), {
    ok: false,
    reason: "missing",
    file: "/gone",
  });
});

test("a macOS .app bundle path runs the binary inside it", () => {
  assert.equal(launch.unwrapApp("/Applications/Earheart.app"), "/Applications/Earheart.app/Contents/MacOS/Earheart");
  assert.equal(launch.unwrapApp("/Applications/Earheart.app/"), "/Applications/Earheart.app/Contents/MacOS/Earheart");
  assert.equal(launch.unwrapApp("/usr/bin/earheart"), "/usr/bin/earheart");
});

test("run spawns detached with no stdio and lets the process go", async () => {
  const calls = [];
  let unrefs = 0;
  const spawn = (file, args, opts) => {
    calls.push([file, args, opts]);
    const child = new EventEmitter();
    child.unref = () => unrefs++;
    process.nextTick(() => child.emit("spawn"));
    return child;
  };
  await launch.run("/opt/Earheart/earheart", "--toggle", { spawn });
  assert.deepEqual(calls, [
    ["/opt/Earheart/earheart", ["--toggle"], { detached: true, stdio: "ignore", windowsHide: true }],
  ]);
  assert.equal(unrefs, 1);
});

test("run rejects when spawn throws synchronously", async () => {
  const spawn = () => {
    throw new Error("invalid executable");
  };
  await assert.rejects(launch.run("/x", "--toggle", { spawn }), /invalid executable/);
});

test("run rejects when the process cannot start", async () => {
  const spawn = () => {
    const child = new EventEmitter();
    process.nextTick(() => child.emit("error", Object.assign(new Error("EACCES"), { code: "EACCES" })));
    return child;
  };
  await assert.rejects(launch.run("/x", "--toggle", { spawn }), /EACCES/);
});

test("data folders per platform: the packaged name first", () => {
  assert.deepEqual(status.dataDirs({ platform: "darwin", home: "/Users/a", env: {} }), [
    "/Users/a/Library/Application Support/Earheart",
    "/Users/a/Library/Application Support/earheart",
  ]);
  assert.deepEqual(status.dataDirs({ platform: "win32", home: "C:\\Users\\a", env: { APPDATA: "C:\\R" } }), [
    "C:\\R\\Earheart",
    "C:\\R\\earheart",
  ]);
  assert.deepEqual(status.dataDirs({ platform: "linux", home: "/home/a", env: { XDG_CONFIG_HOME: "/x" } }), [
    "/x/Earheart",
    "/x/earheart",
  ]);
});

/** @param {unknown} body */
const fakeFs = (body) => ({
  readFileSync: () => (typeof body === "string" ? body : JSON.stringify(body)),
});
const good = { app: "earheart", schema: 1, pid: 77, version: "1.0.0", phase: "recording", since: 1 };

test("readStatus accepts only a well-formed file from a live process", () => {
  const alive = (pid) => pid === 77;
  assert.deepEqual(status.readStatus("/d", { fs: fakeFs(good), alive }), {
    running: true,
    phase: "recording",
    version: "1.0.0",
    models: null,
    usage: null,
  });
  const rejects = [
    "not json",
    null,
    { ...good, app: "other" },
    { ...good, schema: 2 },
    { ...good, pid: 78 },
    { ...good, pid: "77" },
    { ...good, pid: 0 },
    { ...good, phase: "paused" },
  ];
  for (const body of rejects) {
    assert.deepEqual(status.readStatus("/d", { fs: fakeFs(body), alive }), status.NOT_RUNNING, JSON.stringify(body));
  }
  const missing = {
    readFileSync: () => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
  };
  assert.deepEqual(status.readStatus("/d", { fs: missing, alive }), status.NOT_RUNNING);
});

test("follow reports the status at once, then only changes, and closes cleanly", () => {
  let current = status.NOT_RUNNING;
  const seen = [];
  /** @type {(() => void)[]} */
  const watched = [];
  let closedWatchers = 0;
  let poll = null;
  let cleared = null;
  const follower = status.follow({
    dirs: ["/a", "/b"],
    onChange: (s) => seen.push(s.phase),
    read: () => current,
    watch: (_dir, onEvent) => {
      watched.push(onEvent);
      return { close: () => closedWatchers++ };
    },
    setInterval: (fn) => {
      poll = fn;
      return "timer";
    },
    clearInterval: (h) => {
      cleared = h;
    },
  });
  assert.deepEqual(seen, [null]);
  poll();
  assert.deepEqual(seen, [null]);
  current = { running: true, phase: "recording", version: null };
  watched[0]();
  watched[1]();
  assert.deepEqual(seen, [null, "recording"]);
  current = { running: true, phase: "idle", version: null };
  poll();
  assert.deepEqual(seen, [null, "recording", "idle"]);
  follower.close();
  assert.equal(closedWatchers, 2);
  assert.equal(cleared, "timer");
});

const MODELS = {
  stt: { engine: "builtin", loaded: true },
  cleanup: { engine: "off", loaded: false },
  unloadAt: 5000,
  idleUnloadMinutes: 2,
};
const USAGE = {
  today: { takes: 1, words: 10, speechMs: 5000 },
  week: [{ date: "2026-12-05", takes: 1, words: 10, speechMs: 5000 }],
  totals: { takes: 4, words: 90, speechMs: 40000 },
  streak: { current: 1, longest: 2 },
  avgWpm: 135,
  timeSavedMs: null,
};

test("the models and usage sections are read when well formed", () => {
  const alive = () => true;
  const s = status.readStatus("/d", { fs: fakeFs({ ...good, models: MODELS, usage: USAGE }), alive });
  assert.deepEqual(s.models, MODELS);
  assert.deepEqual(s.usage, USAGE);
});

test("a malformed section reads as missing, never as Earheart not running", () => {
  const alive = () => true;
  const bad = [
    { models: { ...MODELS, stt: { engine: "gpu", loaded: true } } },
    { models: { ...MODELS, unloadAt: "soon" } },
    { models: { ...MODELS, idleUnloadMinutes: -1 } },
    { usage: { ...USAGE, today: { takes: 1, words: -5, speechMs: 0 } } },
    { usage: { ...USAGE, week: [{ takes: 1, words: 1, speechMs: 1 }] } },
    { usage: { ...USAGE, streak: null } },
    { usage: { ...USAGE, avgWpm: "fast" } },
    { models: [], usage: "lots" },
  ];
  for (const extra of bad) {
    const s = status.readStatus("/d", { fs: fakeFs({ ...good, models: MODELS, usage: USAGE, ...extra }), alive });
    assert.equal(s.running, true, JSON.stringify(extra));
    const broken = Object.keys(extra);
    for (const key of broken) assert.equal(s[key], null, `${key}: ${JSON.stringify(extra)}`);
  }
});

test("the stats actions open Settings → Activity, the stats Earheart shows", () => {
  assert.equal(actionFor(`${PLUGIN_UUID}.models`)?.flag, "--stats");
  assert.equal(actionFor(`${PLUGIN_UUID}.usage`)?.flag, "--stats");
  assert.equal(actionFor(`${PLUGIN_UUID}.models`)?.display, "models");
  assert.equal(actionFor(`${PLUGIN_UUID}.usage`)?.display, "usage");
});

test("every key image and action icon carries the Earheart heart", () => {
  const { OUTER } = require(path.join(PLUGIN_DIR, "bin", "mark"));
  for (const entry of manifest.Actions) {
    for (const image of [entry.Icon, ...entry.States.map((st) => st.Image)]) {
      const svg = fs.readFileSync(path.join(PLUGIN_DIR, `${image}.svg`), "utf8");
      assert.ok(svg.includes(OUTER), `${image}.svg has no Earheart heart`);
    }
  }
  for (const name of Object.values(KEY_IMAGES)) {
    assert.ok(fs.readFileSync(path.join(PLUGIN_DIR, `${name}.svg`), "utf8").includes(OUTER), name);
  }
});

test("the committed images are what the generator draws now", () => {
  // Re-run scripts/gen-streamdeck-icons.js (make streamdeck-icons) after a
  // change to bin/mark.js or a glyph.
  const { execFileSync } = require("node:child_process");
  const os = require("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "earheart-sd-imgs-"));
  try {
    execFileSync(process.execPath, [path.join(ROOT, "scripts", "gen-streamdeck-icons.js"), dir], { stdio: "ignore" });
    const list = (d) =>
      fs
        .readdirSync(d, { recursive: true })
        .filter((f) => fs.statSync(path.join(d, f)).isFile())
        .sort();
    assert.deepEqual(list(dir), list(path.join(PLUGIN_DIR, "imgs")));
    // A Windows checkout gives the text files CRLF line endings; the
    // generator writes LF. The PNGs are compared byte for byte.
    const read = (/** @type {string} */ file) =>
      /\.(svg|txt)$/.test(file) ? fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n") : fs.readFileSync(file);
    for (const f of list(dir)) {
      assert.deepEqual(read(path.join(dir, f)), read(path.join(PLUGIN_DIR, "imgs", f)), f);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an older Earheart (running, no status file) is told apart from one that isn't running", async () => {
  const win = (out) => status.earheartProcessRunning({ platform: "win32", exec: async () => out });
  assert.equal(await win('"Earheart.exe","1234","Console","1","180,000 K"\r\n'), true);
  assert.equal(await win("INFO: No tasks are running which match the specified criteria.\r\n"), false);
  const calls = [];
  const mac = await status.earheartProcessRunning({
    platform: "darwin",
    exec: async (file, args) => {
      calls.push([file, ...args]);
      return "4321\n";
    },
  });
  assert.equal(mac, true);
  assert.deepEqual(calls, [["pgrep", "-x", "Earheart"]]);
  const none = await status.earheartProcessRunning({
    platform: "linux",
    exec: async () => {
      throw new Error("exit 1");
    },
  });
  assert.equal(none, false);
});

test("follow reports SILENT while an Earheart without a status file runs, and stops asking once it reports", async () => {
  let current = status.NOT_RUNNING;
  let running = true;
  let asks = 0;
  let t = 0;
  const seen = [];
  const follower = status.follow({
    dirs: ["/a"],
    onChange: (s) => seen.push(s.silent ? "silent" : s.running ? s.phase : "off"),
    read: () => current,
    watch: () => null,
    probe: async () => {
      asks++;
      return running;
    },
    probeMs: 5000,
    now: () => t,
    setInterval: () => "timer",
    clearInterval: () => {},
  });
  await new Promise((r) => setImmediate(r));
  // One answer isn't enough: a current Earheart starting up has no file yet.
  assert.deepEqual(seen, ["off"]);
  // Not asked again within probeMs.
  follower.check();
  assert.equal(asks, 1);
  t = 5000;
  follower.check();
  await new Promise((r) => setImmediate(r));
  assert.equal(asks, 2);
  assert.deepEqual(seen, ["off", "silent"]);
  // The new Earheart starts reporting: its status wins.
  current = { running: true, phase: "idle", version: "1", models: null, usage: null };
  follower.check();
  assert.deepEqual(seen, ["off", "silent", "idle"]);
  // It quits and nothing else runs: off again after the next ask.
  current = status.NOT_RUNNING;
  running = false;
  t = 11_000;
  follower.check();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(seen.at(-1), "off");
  follower.close();
});

test("follow doesn't ask for an update while a current Earheart quits or starts", async () => {
  let current = { running: true, phase: "idle", version: "1", models: null, usage: null };
  let t = 0;
  const seen = [];
  const follower = status.follow({
    dirs: ["/a"],
    onChange: (s) => seen.push(s.silent ? "silent" : s.running ? s.phase : "off"),
    read: () => current,
    watch: () => null,
    // The process lingers a moment after removing its file.
    probe: async () => true,
    probeMs: 5000,
    now: () => t,
    setInterval: () => "timer",
    clearInterval: () => {},
  });
  current = status.NOT_RUNNING;
  follower.check();
  await new Promise((r) => setImmediate(r));
  // Back before the second answer (a restart): never silent.
  current = { running: true, phase: "idle", version: "1", models: null, usage: null };
  t = 5000;
  follower.check();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(seen, ["idle", "off", "idle"]);
  follower.close();
});

test("phaseLook for an older Earheart: the plain mark and the user's own title, not Off", () => {
  assert.deepEqual(phaseLook(status.SILENT), { image: "idle", title: undefined });
});
