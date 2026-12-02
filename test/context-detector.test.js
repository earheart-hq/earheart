// The destination detector (#336): bounded, never throws, and returns the
// hostname only. A fake `exec` stands in for osascript, so this proves the
// control flow, not what macOS does — that needs a real-OS check.

const { test } = require("node:test");
const assert = require("node:assert");
const { withStubs } = require("./helpers/stub-modules");

const detectorPath = require.resolve("../main/context-detector");
const loggerPath = require.resolve("../main/util/logger");

function load() {
  const logs = [];
  const mod = withStubs(
    { [loggerPath]: { info() {}, warn: (...a) => logs.push(a.join(" ")), error: (...a) => logs.push(a.join(" ")) } },
    [detectorPath],
    () => require(detectorPath)
  );
  return { ...mod, logs };
}

function fakeExec(frontmost, urls = {}) {
  const calls = [];
  const exec = async (_cmd, args) => {
    const script = args[1];
    calls.push(script);
    if (script.includes("System Events")) return `${frontmost}\n`;
    const m = script.match(/application id "([^"]+)"/);
    const out = urls[m?.[1]];
    if (out instanceof Error) throw out;
    return `${out}\n`;
  };
  return { exec, calls };
}

test("not macOS: unsupported, and nothing is executed", async () => {
  const { createContextDetector } = load();
  let ran = false;
  const d = createContextDetector({
    platform: "linux",
    exec: async () => {
      ran = true;
      return "";
    },
  });
  assert.strictEqual(d.supported, false);
  assert.deepStrictEqual(await d.detect(), { supported: false, app: null, host: null });
  assert.strictEqual(ran, false);
});

test("a frontmost browser yields its bundle id and only the host", async () => {
  const { createContextDetector, logs } = load();
  const { exec, calls } = fakeExec("com.google.Chrome, Google Chrome", {
    "com.google.Chrome": "https://user:pw@www.GitHub.com/org/private-repo/issues/1?token=secret#x",
  });
  const out = await createContextDetector({ platform: "darwin", exec }).detect();
  assert.deepStrictEqual(out, {
    supported: true,
    app: { id: "com.google.Chrome", name: "Google Chrome" },
    host: "github.com",
  });
  assert.ok(!JSON.stringify(out).includes("secret"));
  assert.ok(calls[1].includes("active tab"));
  assert.ok(logs.every((l) => !/secret|private-repo/.test(l)));
});

test("Safari is asked with its own tab term", async () => {
  const { createContextDetector } = load();
  const { exec, calls } = fakeExec("com.apple.Safari, Safari", { "com.apple.Safari": "https://example.com/" });
  const out = await createContextDetector({ platform: "darwin", exec }).detect();
  assert.strictEqual(out.host, "example.com");
  assert.ok(calls[1].includes("current tab"));
});

test("a non-browser frontmost app is never asked for a URL, and no browser is touched", async () => {
  const { createContextDetector } = load();
  const { exec, calls } = fakeExec("com.apple.Terminal, Terminal");
  const out = await createContextDetector({ platform: "darwin", exec }).detect();
  assert.deepStrictEqual(out, { supported: true, app: { id: "com.apple.Terminal", name: "Terminal" }, host: null });
  assert.strictEqual(calls.length, 1, "only the frontmost-app query ran");
});

test("browser automation denied: app stays known, host unavailable, URL never logged", async () => {
  const { createContextDetector, logs } = load();
  const { exec } = fakeExec("com.brave.Browser, Brave", {
    "com.brave.Browser": new Error("Not authorized to send Apple events to Brave (https://secret.example/path)"),
  });
  const out = await createContextDetector({ platform: "darwin", exec }).detect();
  assert.deepStrictEqual([out.app.id, out.host], ["com.brave.Browser", null]);
  assert.ok(logs.length > 0 && logs.every((l) => !l.includes("secret.example")));
});

test("a page that is not a website (about:blank, file:) gives no host", async () => {
  const { createContextDetector } = load();
  for (const url of ["about:blank", "file:///Users/me/doc.html", "missing value"]) {
    const { exec } = fakeExec("com.apple.Safari, Safari", { "com.apple.Safari": url });
    assert.strictEqual((await createContextDetector({ platform: "darwin", exec }).detect()).host, null, url);
  }
});

test("a failing or hanging osascript is unavailable and bounded, never a rejection", async () => {
  const { createContextDetector } = load();
  const failing = createContextDetector({
    platform: "darwin",
    exec: async () => {
      throw new Error("boom");
    },
  });
  assert.deepStrictEqual(await failing.detect(), { supported: false, app: null, host: null });
  const hung = createContextDetector({ platform: "darwin", timeoutMs: 20, exec: () => new Promise(() => {}) });
  const started = Date.now();
  assert.deepStrictEqual(await hung.detect(), { supported: false, app: null, host: null });
  assert.ok(Date.now() - started < 1000);
});

// #427 N5: the first query to a browser waits on macOS's Automation dialog.
// Killing it at the dictation's deadline would take the dialog down and raise
// it again on every dictation until the user is quick enough. The dictation
// stops waiting; the query lives on, and is not started a second time.
test("a browser query waiting on the Automation dialog is not killed or repeated", async () => {
  const { createContextDetector, QUERY_TIMEOUT_MS } = load();
  const runs = [];
  let answer;
  const exec = async (cmd, args, opts) => {
    runs.push({ cmd, script: args[1], timeout: opts.timeout });
    if (args[1].includes("System Events")) return "com.google.Chrome, Google Chrome\n";
    return new Promise((resolve) => {
      answer = resolve;
    }); // the dialog is up
  };
  const d = createContextDetector({ platform: "darwin", exec, answerMs: 20 });

  const first = await d.detect();
  assert.deepStrictEqual(
    first,
    { supported: true, app: { id: "com.google.Chrome", name: "Google Chrome" }, host: null },
    "the app is still known"
  );
  assert.strictEqual(runs.length, 2);
  assert.strictEqual(runs[1].timeout, QUERY_TIMEOUT_MS, "long enough to answer the dialog");
  assert.ok(QUERY_TIMEOUT_MS >= 30000);
  assert.ok(
    runs.every((r) => r.cmd === "/usr/bin/osascript"),
    "by absolute path"
  );

  // The next dictation, dialog still up: no second browser query.
  const second = await d.detect();
  assert.strictEqual(second.host, null);
  assert.strictEqual(runs.filter((r) => r.script.includes("application id")).length, 1);

  // The user answers; the query ends, and the next dictation asks again.
  answer("https://example.com/\n");
  await new Promise((resolve) => setImmediate(resolve));
  const before = runs.length;
  const third = d.detect();
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(runs.length, before + 2, "a fresh browser query once the first has ended");
  await third;
});
