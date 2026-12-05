// renderer/forms/: the ES modules Settings and the wizard both import (epic
// #427 M7). Each page's own use is driven in settings-contract.test.js; this
// pins the shared behaviour once, and that Node loads the directory as ES
// modules (its package.json), as the pages' browser does.

const { test } = require("node:test");
const assert = require("node:assert");

const controls = () => import("../renderer/forms/controls.js");
const microphones = () => import("../renderer/forms/microphones.js");

// A <select> as far as the picker uses it: value follows the selected option.
function fakeSelect(values = [""]) {
  return {
    options: values.map((value) => ({ value, textContent: value })),
    selectedIndex: 0,
    get value() {
      return this.options[this.selectedIndex]?.value ?? "";
    },
    set value(value) {
      this.selectedIndex = this.options.findIndex((option) => option.value === value);
    },
    get length() {
      return this.options.length;
    },
    appendChild(option) {
      this.options.push(option);
    },
  };
}
const fakeDocument = { createElement: () => ({ value: "", textContent: "" }) };
const t = (key, params) => (params ? `${key} ${JSON.stringify(params)}` : key);
const stream = { getTracks: () => [{ stop() {} }] };

test("number fields clamp to their own range and keep the fallback for blank or junk", async () => {
  const { num, numInRange } = await controls();
  const field = (value) => ({ value, min: "0", max: "80" });
  assert.strictEqual(numInRange(field("35"), 20), 35);
  assert.strictEqual(numInRange(field("-5"), 20), 0);
  assert.strictEqual(numInRange(field("99"), 20), 80);
  assert.strictEqual(numInRange(field(""), 20), 20);
  assert.strictEqual(numInRange(field("abc"), 20), 20);
  assert.strictEqual(num(field("0.25"), 0, 2, 1), 0.25);
});

test("the cleanup style slider: saved stop, clean fallback, stored id and label", async () => {
  const { styleIndex, sliderStyleId, showStyleLabel } = await controls();
  const styles = [
    { id: "verbatim", label: "Verbatim", hint: "As said" },
    { id: "clean", label: "Clean", hint: "Tidied" },
  ];
  assert.strictEqual(styleIndex(styles, "verbatim"), 0);
  assert.strictEqual(styleIndex(styles, "custom"), 1, "a style with no stop starts at clean");
  assert.strictEqual(styleIndex([{ id: "a" }], "custom"), 0);
  assert.strictEqual(sliderStyleId(styles, { value: "1" }), "clean");
  assert.strictEqual(sliderStyleId([], { value: "0" }), "clean");
  const attrs = {};
  const slider = { value: "0", setAttribute: (k, v) => (attrs[k] = v) };
  const label = {};
  const hint = {};
  assert.strictEqual(showStyleLabel(styles, slider, { label, hint }), styles[0]);
  assert.deepStrictEqual(
    [label.textContent, hint.textContent, attrs["aria-valuetext"]],
    ["Verbatim", "As said", "Verbatim — As said"]
  );
});

test("cleanup off makes its fields inert, not just dimmed", async () => {
  const { syncCleanupFields } = await controls();
  const classes = new Set();
  const fields = { inert: false, classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) } };
  syncCleanupFields({ checked: false }, fields);
  assert.ok(fields.inert && classes.has("disabled"));
  syncCleanupFields({ checked: true }, fields);
  assert.ok(!fields.inert && !classes.has("disabled"));
});

test("the output-mode radio falls back to paste for a mode the form lacks", async () => {
  const { checkOutputMode, outputModeChanged } = await controls();
  const radios = { paste: { checked: false }, clipboard: { checked: false } };
  const root = { querySelector: (sel) => radios[sel.match(/value="([^"]+)"/)[1]] || null };
  checkOutputMode(root, "clipboard");
  assert.ok(radios.clipboard.checked);
  checkOutputMode(root, "something-new");
  assert.ok(radios.paste.checked);
  const out = (mode, restoreClipboard = true) => ({ output: { mode, restoreClipboard } });
  assert.strictEqual(outputModeChanged(out("paste"), out("paste")), false);
  assert.strictEqual(outputModeChanged(out("paste"), out("paste", false)), true);
});

test("main-owned fields are taken from a change; the form's own are left alone", async () => {
  const { takeMainOwned } = await controls();
  const current = { overlay: null, customModels: [], updates: { autoCheck: false, remind: true, skippedVersion: "" } };
  const saved = {
    overlay: { x: 1 },
    customModels: [{ id: "m" }],
    updates: { autoCheck: true, remind: false, skippedVersion: "1.2.3", lastSeenVersion: "1.2.0", lastCheckedAt: 42 },
  };
  takeMainOwned(current, saved);
  assert.deepStrictEqual(current, {
    overlay: { x: 1 },
    customModels: [{ id: "m" }],
    updates: { autoCheck: false, remind: true, skippedVersion: "1.2.3", lastSeenVersion: "1.2.0", lastCheckedAt: 42 },
  });
});

test("the picker keeps the saved device selectable and never moves the selection", async () => {
  const { showSavedMicrophone, listMicrophones, missingSavedMicrophone } = await microphones();
  const select = fakeSelect();
  showSavedMicrophone(select, "saved", { document: fakeDocument, t });
  assert.strictEqual(select.value, "saved");
  showSavedMicrophone(select, "saved", { document: fakeDocument, t });
  assert.strictEqual(select.options.length, 2, "seeding twice adds one option");
  // A device id is text, not a selector: quotes and brackets are fine.
  const odd = 'mic"]-1';
  const devices = [
    { kind: "audioinput", deviceId: "default", label: "Default" },
    { kind: "audioinput", deviceId: odd, label: "" },
    { kind: "videoinput", deviceId: "cam", label: "Camera" },
  ];
  const listed = await listMicrophones(select, {
    document: fakeDocument,
    t,
    mediaDevices: { getUserMedia: async () => stream, enumerateDevices: async () => devices },
  });
  assert.deepStrictEqual(listed.devices, devices);
  assert.deepStrictEqual(
    listed.microphones.map((d) => d.deviceId),
    [odd]
  );
  assert.deepStrictEqual(
    select.options.map((o) => o.value),
    ["", "saved", odd]
  );
  assert.strictEqual(select.options[2].textContent, 'rt.microphoneNumbered {"n":"2"}');
  assert.strictEqual(select.value, "saved");
  assert.strictEqual(missingSavedMicrophone(select, "saved", listed), select.options[1]);
  assert.strictEqual(missingSavedMicrophone(select, odd, listed), null);
  assert.strictEqual(missingSavedMicrophone(select, "", listed), null);
});

test("the picker reports a refused or failed discovery as null", async () => {
  const { listMicrophones } = await microphones();
  const select = fakeSelect();
  const denied = {
    getUserMedia: async () => {
      throw new Error("NotAllowedError");
    },
    enumerateDevices: async () => [],
  };
  assert.strictEqual(await listMicrophones(select, { document: fakeDocument, t, mediaDevices: denied }), null);
  assert.strictEqual(select.options.length, 1);
});

// Live apply sends a base URL field on its typing pause; a pause mid-edit
// must not point a section at another server (main would drop its saved key).
test("a base URL being typed applies only when complete and on the same server", async () => {
  const { baseUrlToApply } = await controls();
  const saved = "http://127.0.0.1:8484/v1";
  const apply = (typed, editing = true) => baseUrlToApply({ typed, saved, editing });
  // Done editing (blur, change, close): what the field holds, trimmed.
  assert.strictEqual(apply(" https://elsewhere.example/v1 ", false), "https://elsewhere.example/v1");
  assert.strictEqual(apply("htt", false), "htt");
  // Mid-edit: a complete http(s) URL on the saved origin applies as typed.
  assert.strictEqual(apply("http://127.0.0.1:8484/v2"), "http://127.0.0.1:8484/v2");
  assert.strictEqual(apply(" http://127.0.0.1:8484 "), "http://127.0.0.1:8484");
  // Mid-edit: anything else waits, and the saved URL goes instead.
  for (const typed of [
    "",
    "h",
    "http://",
    "http://1",
    "http://127.0.0.1:848",
    "ftp://127.0.0.1:8484",
    "https://elsewhere.example/v1",
  ]) {
    assert.strictEqual(apply(typed), saved, typed);
  }
  // Typing the whole URL over, a character at a time, never leaves the origin.
  for (let n = 0; n <= saved.length; n++) {
    assert.strictEqual(new URL(apply(saved.slice(0, n))).origin, new URL(saved).origin, saved.slice(0, n));
  }
  // No saved URL yet (a fresh voice command section): a new server waits too.
  assert.strictEqual(
    baseUrlToApply({ typed: "https://llm.example/v1", saved: "", editing: true }),
    "",
    "a new server waits for the edit to end"
  );
  assert.strictEqual(
    baseUrlToApply({ typed: "https://llm.example/v1", saved: "", editing: false }),
    "https://llm.example/v1"
  );
});
