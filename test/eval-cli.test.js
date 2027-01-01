// Exercise the Electron evaluation commands with local audio and a fake engine.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createRequire } = require("node:module");
const { runInNewContext } = require("node:vm");
const { stubModules } = require("./helpers/stub-modules");
const { encodeWav } = require("../main/util/wav");

function launch(script, args, app, stubs) {
  const file = require.resolve(`../scripts/${script}`);
  const load = createRequire(file);
  runInNewContext(fs.readFileSync(file, "utf8"), {
    __filename: file,
    __dirname: path.dirname(file),
    module: {},
    require: (id) => (id === "electron" ? { app } : (stubs[id] ?? load(id))),
    process: {
      cwd: process.cwd,
      argv: ["electron", file, ...args],
      versions: { electron: "test" },
      stdout: { write() {} },
    },
    console,
  });
}

test("latency presets keep both built-in engines and override only preview and cleanup", () => {
  for (const config of ["default", "no-preview", "stt-only", "preview-raw"]) {
    let settings;
    const app = { setPath() {}, commandLine: { appendSwitch() {} }, whenReady: () => new Promise(() => {}) };
    const fakeFs = {
      existsSync: () => true,
      mkdtempSync: () => "tmp",
      writeFileSync: (_, data) => (settings = JSON.parse(data)),
    };
    launch("e2e-latency", ["--wav=a.wav", `--config=${config}`], app, { "node:fs": fakeFs });
    const stt = { engine: "builtin" };
    const cleanup = { engine: "builtin" };
    if (config === "no-preview" || config === "stt-only") stt.livePreview = { enabled: false };
    if (config === "preview-raw" || config === "stt-only") cleanup.enabled = false;
    assert.deepEqual(settings, { output: { mode: "clipboard" }, engines: { idleUnloadMinutes: 0 }, stt, cleanup });
  }
});

test("decode commands load on demand, reload after exit, time and score the same clip", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "earheart-eval-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const corpus = path.join(dir, "corpus", "fleurs-en_us-test");
  const file = path.join(corpus, "pcm16", "tone.wav");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(path.join(corpus, "test.tsv"), "1\ttone.wav\tHello\thello\t-\t160000\tFEMALE");
  fs.writeFileSync(path.join(corpus, "pcm16", ".complete"), "");
  fs.writeFileSync(file, encodeWav(new Int16Array(160000).fill(4000)));
  const manager = { ...require("../main/engines/model-manager"), isInstalled: () => true };
  let createHost;
  t.after(stubModules({ [require.resolve("../main/engines/host")]: { createHost: (opts) => createHost(opts) } }));
  for (const name of ["long-decode", "short-takes"]) {
    const long = name === "long-decode";
    const calls = [];
    let onExit;
    createHost = ({ serviceName }) => ({
      onExit: (fn) => (onExit = fn),
      stop: () => calls.push(serviceName),
      async request(type, payload, { timeoutMs }) {
        calls.push([type, timeoutMs]);
        if (type === "transcribe") {
          assert.equal(payload.wav.byteLength, 320044);
          if (calls.length === 2) onExit();
          return { text: " Hello ", decodeMs: 42 };
        }
      },
    });
    const out = path.join(dir, `${name}.json`);
    const args = long
      ? ["--targets=10", "--single"]
      : [`--model-dir=${dir}`, "--singles=0", "--multis=0", "--modes=whole,merged", `--take=${file}=Hello`];
    const code = await new Promise((exit) => {
      const app = { exit, whenReady: async () => {} };
      launch(`eval-${name}`, [`--cache-dir=${dir}`, `--out=${out}`, ...args], app, {
        "../main/engines/model-manager": manager,
      });
    });
    assert.equal(code, 0);
    const load = ["load-stt", 600000];
    const transcribe = ["transcribe", long ? 200000 : 180000];
    assert.deepEqual(calls, [
      load,
      transcribe,
      load,
      transcribe,
      ...(long ? [transcribe, transcribe, transcribe] : []),
      `earheart-${name}`,
    ]);
    const result = JSON.parse(fs.readFileSync(out, "utf8"));
    const rows = result.runs ?? result.rows;
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.equal(row.text, "Hello");
      assert.equal(row.wer, 0);
      assert.equal(row.decodeMs, 42);
      assert.equal("ratio" in row, long);
      assert.equal("counts" in row, !long);
    }
  }
});
