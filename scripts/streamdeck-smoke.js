#!/usr/bin/env node
// Run the real Stream Deck plugin process (streamdeck/.../bin/plugin.js)
// against a stand-in for the Stream Deck app, with no Stream Deck installed:
// a minimal WebSocket server on localhost plays Stream Deck, a temp folder
// plays Earheart's data folder, and a small script plays the Earheart binary
// (it records the flag it was run with).
//
// Checks: the plugin registers; a record key shows "not running", then each
// phase Earheart publishes; key presses run the right flag; the Models key
// counts down and the Usage key turns its pages; a missing app path raises an
// alert. Exits non-zero on the first failure.
//
//   node scripts/streamdeck-smoke.js

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const { dataDirs } = require("../streamdeck/dev.cleanunicorn.earheart.sdPlugin/bin/status");

const PLUGIN = path.join(__dirname, "..", "streamdeck", "dev.cleanunicorn.earheart.sdPlugin");
const TOGGLE = "dev.cleanunicorn.earheart.toggle";
const PAUSE = "dev.cleanunicorn.earheart.pause";
const MODELS = "dev.cleanunicorn.earheart.models";
const USAGE = "dev.cleanunicorn.earheart.usage";

/* ---------- a minimal WebSocket server (text frames only) ---------- */

function acceptKey(key) {
  return crypto.createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
}

/** @param {Buffer} buf */
function* frames(buf) {
  let at = 0;
  while (at + 2 <= buf.length) {
    const op = buf[at] & 0x0f;
    let len = buf[at + 1] & 0x7f;
    const masked = buf[at + 1] & 0x80;
    let head = 2;
    if (len === 126) {
      len = buf.readUInt16BE(at + 2);
      head = 4;
    } else if (len === 127) {
      len = Number(buf.readBigUInt64BE(at + 2));
      head = 10;
    }
    const maskAt = at + head;
    const dataAt = maskAt + (masked ? 4 : 0);
    if (dataAt + len > buf.length) return at;
    const data = Buffer.from(buf.subarray(dataAt, dataAt + len));
    if (masked) for (let i = 0; i < len; i++) data[i] ^= buf[maskAt + (i % 4)];
    yield { op, data };
    at = dataAt + len;
  }
  return at;
}

/** @param {string} text */
function textFrame(text) {
  const data = Buffer.from(text);
  const head =
    data.length < 126
      ? Buffer.from([0x81, data.length])
      : Buffer.concat([Buffer.from([0x81, 126]), Buffer.from([data.length >> 8, data.length & 0xff])]);
  return Buffer.concat([head, data]);
}

function fakeStreamDeck() {
  /** @type {any[]} */
  const received = [];
  /** @type {import("node:net").Socket | null} */
  let client = null;
  const server = http.createServer();
  server.on("upgrade", (req, socket) => {
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${acceptKey(req.headers["sec-websocket-key"])}\r\n\r\n`
    );
    client = socket;
    let pending = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      const it = frames(pending);
      let step = it.next();
      while (!step.done) {
        if (step.value.op === 1) received.push(JSON.parse(step.value.data.toString("utf8")));
        if (step.value.op === 8) socket.end();
        step = it.next();
      }
      pending = pending.subarray(step.value);
    });
    socket.on("error", () => {});
  });
  return {
    received,
    listen: () => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port))),
    /** @param {Record<string, unknown>} msg */
    send: (msg) => client?.write(textFrame(JSON.stringify(msg))),
    /** Close the connection, as Stream Deck does when it quits. */
    close: () => {
      client?.end(Buffer.from([0x88, 0]));
      server.close();
    },
  };
}

/* ---------- the run ---------- */

/**
 * @param {() => boolean} check
 * @param {string} what
 */
async function until(check, what, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "earheart-streamdeck-"));
  // A home of its own, so the plugin never sees a real Earheart's data folder
  // (macOS: ~/Library/Application Support, Windows: %APPDATA%, Linux: XDG).
  const home = path.join(tmp, "home");
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, "AppData", "Roaming"),
    XDG_CONFIG_HOME: path.join(home, ".config"),
  };
  const dataDir = dataDirs({ env, home })[0];
  fs.mkdirSync(dataDir, { recursive: true });
  // The stand-in Earheart binary: appends its flag to a log.
  const runLog = path.join(tmp, "runs.log");
  const fakeApp = path.join(tmp, "earheart");
  fs.writeFileSync(fakeApp, `#!/bin/sh\necho "$1" >> "${runLog}"\n`, { mode: 0o755 });
  const runs = () => (fs.existsSync(runLog) ? fs.readFileSync(runLog, "utf8").trim().split("\n") : []);
  /**
   * @param {string} phase
   * @param {Record<string, unknown>} [sections] models / usage
   */
  const publish = (phase, sections = {}) =>
    fs.writeFileSync(
      path.join(dataDir, "status.json"),
      JSON.stringify({
        app: "earheart",
        schema: 1,
        pid: process.pid,
        version: "0.0.0-smoke",
        phase,
        since: Date.now(),
        ...sections,
      })
    );

  const deck = fakeStreamDeck();
  const port = await deck.listen();
  const plugin = spawn(
    process.execPath,
    [
      path.join(PLUGIN, "bin", "plugin.js"),
      "-port",
      String(port),
      "-pluginUUID",
      "PLUGIN-CTX",
      "-registerEvent",
      "registerPlugin",
      "-info",
      "{}",
    ],
    { env, stdio: ["ignore", "inherit", "inherit"] }
  );
  const exited = new Promise((resolve) => plugin.once("exit", resolve));
  /** @param {(m: any) => boolean} match */
  const has = (match) => deck.received.some(match);
  /** @param {string} context */
  const lastImage = (context) =>
    deck.received.filter((m) => m.event === "setImage" && m.context === context).at(-1)?.payload.image;
  const svg = (name) =>
    `data:image/svg+xml,${encodeURIComponent(fs.readFileSync(path.join(PLUGIN, "imgs", "keys", `${name}.svg`), "utf8"))}`;

  try {
    await until(() => has((m) => m.event === "registerPlugin" && m.uuid === "PLUGIN-CTX"), "registration");
    await until(() => has((m) => m.event === "getGlobalSettings"), "the global settings request");
    deck.send({ event: "didReceiveGlobalSettings", payload: { settings: { executable: fakeApp } } });

    // Earheart not running yet: the key says so.
    deck.send({ event: "willAppear", action: TOGGLE, context: "rec", payload: { settings: {} } });
    await until(() => has((m) => m.event === "setTitle" && m.context === "rec" && m.payload.title === "Off"), "Off");
    assert.equal(lastImage("rec"), svg("idle"));
    console.log("ok - a record key says Earheart is off");

    const lastTitle = () => deck.received.filter((m) => m.event === "setTitle" && m.context === "rec").at(-1)?.payload;
    // Running and idle: same image as Off, but the key gets its own title back.
    publish("idle");
    await until(() => lastTitle() && !("title" in lastTitle()), "the title reset");
    assert.equal(lastImage("rec"), svg("idle"));
    for (const phase of ["recording", "processing", "idle"]) {
      publish(phase);
      await until(() => lastImage("rec") === svg(phase), `the ${phase} image`);
    }
    console.log("ok - the key follows idle → recording → processing → idle");

    deck.send({ event: "willAppear", action: PAUSE, context: "pause", payload: { settings: {} } });
    deck.send({ event: "keyDown", action: TOGGLE, context: "rec", payload: { settings: {} } });
    await until(() => runs().length === 1, "the toggle run");
    deck.send({ event: "keyDown", action: PAUSE, context: "pause", payload: { settings: {} } });
    await until(() => has((m) => m.event === "showOk" && m.context === "pause"), "showOk on pause");
    await until(() => runs().length === 2, "the pause run");
    assert.deepEqual(runs(), ["--toggle", "--pause"]);
    console.log("ok - key presses run --toggle and --pause");

    // The stats keys: a countdown that ticks, and Usage pages on a tap.
    /** @param {string} context */
    const picture = (context) => decodeURIComponent(lastImage(context) || "");
    const sections = {
      models: {
        stt: { engine: "builtin", loaded: true },
        cleanup: { engine: "builtin", loaded: false },
        unloadAt: Date.now() + 95_500,
        idleUnloadMinutes: 2,
      },
      usage: {
        today: { takes: 3, words: 1284, speechMs: 540_000 },
        week: [{ date: "2026-12-05", takes: 3, words: 1284, speechMs: 540_000 }],
        totals: { takes: 40, words: 48_210, speechMs: 21_960_000 },
        streak: { current: 5, longest: 12 },
        avgWpm: 131,
        timeSavedMs: 51_480_000,
      },
    };
    publish("idle", sections);
    deck.send({ event: "willAppear", action: MODELS, context: "models", payload: { settings: {} } });
    await until(() => />1:3\d</.test(picture("models")), "the Models countdown");
    const first = picture("models").match(/>(\d:\d\d)</)?.[1];
    await until(() => picture("models").match(/>(\d:\d\d)</)?.[1] !== first, "the countdown to tick", 3000);
    console.log(`ok - the Models key counts down (${first} → ${picture("models").match(/>(\d:\d\d)</)?.[1]})`);

    deck.send({ event: "willAppear", action: USAGE, context: "usage", payload: { settings: {} } });
    await until(() => />1,284</.test(picture("usage")), "today's words");
    deck.send({ event: "keyDown", action: USAGE, context: "usage", payload: { settings: {} } });
    deck.send({ event: "keyUp", action: USAGE, context: "usage", payload: { settings: {} } });
    await until(() => />48.2k</.test(picture("usage")), "the all-time view");
    await until(() => has((m) => m.event === "setSettings" && m.payload.view === "total"), "the view saved");
    deck.send({ event: "keyDown", action: USAGE, context: "usage", payload: { settings: {} } });
    await new Promise((r) => setTimeout(r, 600));
    deck.send({ event: "keyUp", action: USAGE, context: "usage", payload: { settings: {} } });
    await until(() => runs().length === 3, "the hold's --stats");
    assert.equal(runs()[2], "--stats");
    console.log("ok - the Usage key shows today, turns the page on a tap, opens the stats on a hold");

    // Earheart quits: the file goes, the key says Off again.
    fs.rmSync(path.join(dataDir, "status.json"));
    await until(
      () => deck.received.filter((m) => m.event === "setTitle" && m.context === "rec").at(-1)?.payload.title === "Off",
      "Off after quit"
    );
    console.log("ok - the key notices Earheart quit");

    deck.send({
      event: "sendToPlugin",
      action: TOGGLE,
      context: "rec",
      payload: { type: "settings", settings: { executable: path.join(tmp, "missing") } },
    });
    await until(
      () => has((m) => m.event === "sendToPropertyInspector" && m.payload.problem === "missing"),
      "the inspector hearing the path is wrong"
    );
    deck.send({ event: "keyDown", action: TOGGLE, context: "rec", payload: { settings: {} } });
    await until(() => has((m) => m.event === "showAlert" && m.context === "rec"), "an alert for a missing app");
    assert.equal(runs().length, 3);
    console.log("ok - a wrong path shows an alert and tells the inspector");

    deck.close();
    const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r("still running"), 3000))]);
    assert.equal(code, 0, "the plugin exits when Stream Deck closes the connection");
    console.log("ok - the plugin exits with Stream Deck");
    console.log("[earheart] stream deck smoke OK");
  } finally {
    plugin.kill();
    deck.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
