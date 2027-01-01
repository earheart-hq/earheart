// renderer/wizard.js before its settings have loaded. Every step handler reads
// `current` (the settings being edited), which bootWizard fills from
// settings:get; until then the steps are inert and Back/Next are disabled, so
// none of those handlers can run. Skip stays live: main saves the defaults
// itself. The module runs against a minimal fake DOM and a scripted bridge;
// the real window is driven in scripts/wizard-smoke.js.

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { i18nClient } = require("./helpers/i18n-client");

function fakeElement(id = "") {
  const el = {
    id,
    hidden: false,
    disabled: false,
    inert: false,
    value: "",
    textContent: "",
    className: "",
    checked: false,
    style: {},
    attrs: {},
    children: [],
    listeners: {},
    selectedOptions: [],
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    addEventListener(type, fn) {
      this.listeners[type] = [...(this.listeners[type] || []), fn];
    },
    setAttribute(name, value) {
      this.attrs[name] = value;
    },
    appendChild(node) {
      this.children.push(node);
      return node;
    },
    append(...nodes) {
      this.children.push(...nodes);
    },
    prepend(...nodes) {
      this.children.unshift(...nodes);
    },
    replaceChildren(...nodes) {
      this.children = nodes;
    },
    remove() {
      this.removed = true;
    },
    focus() {},
    querySelector() {
      return null;
    },
    click() {
      for (const fn of this.listeners.click || []) fn();
    },
  };
  return el;
}

let loads = 0;
// Load a fresh wizard.js whose settings:get / models:status calls answer
// through `invoke`.
async function loadWizard(invoke) {
  const nodes = {};
  const byId = (id) => (nodes[id] ||= fakeElement(id));
  const footer = fakeElement("footer");
  byId("next").parentElement = footer;
  const main = fakeElement("main");
  const steps = ["step-preview", "step-mic", "step-words", "step-output", "step-finish", "step-practice"].map((id) =>
    fakeElement(id)
  );
  const radios = ["paste", "paste-copy", "clipboard"].map((value) => Object.assign(fakeElement(), { value }));
  const created = [];
  globalThis.window = { addEventListener() {} };
  globalThis.ResizeObserver = class {
    observe() {}
  };
  globalThis.document = {
    addEventListener() {},
    getElementById: byId,
    querySelector: (selector) => {
      if (selector === "main") return main;
      if (selector.includes(":checked")) return radios.find((r) => r.checked) || null;
      const value = /\[value="([^"]+)"\]/.exec(selector)?.[1];
      return radios.find((r) => value && r.value === value) || null;
    },
    querySelectorAll: (selector) => (selector === ".step" ? steps : selector.includes("output-mode") ? radios : []),
    createElement: () => {
      const el = fakeElement();
      created.push(el);
      return el;
    },
  };
  globalThis.earheart = { invoke, on() {} };
  globalThis.i18n = i18nClient();
  globalThis.wireHotkeyCapture = (input, handlers) => Object.assign(input, handlers);
  let changed;
  globalThis.followSettingsChanges = (apply) => {
    changed = apply;
    return () => {};
  };
  const wizard = await import(wizardModuleUrl(++loads));
  return { wizard, el: byId, main, radios, created, changed };
}

// wizard.js as an ES module of its own each time: a data: URL is one without
// a package.json to consult (renderer/ has none marking ES modules), its
// relative imports pointed at the real files, and `load` makes it fresh.
const RENDERER = path.join(__dirname, "..", "renderer");
const WIZARD_SOURCE = fs
  .readFileSync(path.join(RENDERER, "wizard.js"), "utf8")
  .replace(/from "(\.\/[^"]+)"/g, (_, rel) => `from "${pathToFileURL(path.join(RENDERER, rel)).href}"`);
/** @param {number} load */
const wizardModuleUrl = (load) => `data:text/javascript,${encodeURIComponent(`${WIZARD_SOURCE}\n// load ${load}\n`)}`;

const settle = () => new Promise((resolve) => setImmediate(resolve));
const pending = () => new Promise(() => {});

test("wizard: before the settings load, the steps are inert and only Skip answers", async () => {
  const { wizard, el, main } = await loadWizard(pending);
  await settle();
  assert.strictEqual(wizard.current, null, "still loading");
  assert.strictEqual(main.inert, true, "the steps (output radios, hotkey, mic) take no input");
  assert.strictEqual(el("next").disabled, true);
  assert.strictEqual(el("back").disabled, true);
  assert.strictEqual(el("skip").disabled, false, "Skip works without the settings");
});

const SETTINGS = {
  hotkey: "CommandOrControl+Shift+Space",
  output: { mode: "paste", restoreClipboard: true },
  history: { enabled: true },
  usage: { enabled: true },
  stt: { livePreview: { enabled: true }, engine: "builtin", builtin: { model: "stt-model" } },
  cleanup: { enabled: false, engine: "builtin", builtin: { model: "cleanup-model" }, style: "clean" },
  audio: { deviceId: "", duckOtherAudio: false, duckLevelPercent: 20 },
};
const MODELS = {
  stt: [{ id: "stt-model", label: "Speech", installed: true }],
  cleanup: [{ id: "cleanup-model", label: "Cleanup", installed: true }],
};
const loaded = (channel) =>
  Promise.resolve(
    channel === "settings:get"
      ? {
          settings: structuredClone(SETTINGS),
          defaults: structuredClone(SETTINGS),
          platform: "linux",
          cleanupStyles: [],
        }
      : structuredClone(MODELS)
  );

test("wizard: once the settings load, the steps answer", async (t) => {
  // Classic scripts wizard.html loads before the module; only what boot calls.
  Object.assign(globalThis, {
    VOCAB_PACKS: [],
    ModelProgress: require("../renderer/model-progress"),
    setHotkeyPlatform() {},
    showForPlatform() {},
    sharedBaseline: require("../renderer/settings-sync").sharedBaseline,
    displayHotkey: (accelerator) => accelerator,
    displayedOutputMode: require("../renderer/settings-sync").displayedOutputMode,
  });
  t.after(() => {
    for (const name of [
      "VOCAB_PACKS",
      "ModelProgress",
      "setHotkeyPlatform",
      "showForPlatform",
      "sharedBaseline",
      "displayHotkey",
      "displayedOutputMode",
    ])
      delete globalThis[name];
  });
  const { wizard, el, main, changed } = await loadWizard(loaded);
  await settle();
  assert.strictEqual(wizard.current?.hotkey, SETTINGS.hotkey);
  assert.strictEqual(main.inert, false);
  assert.strictEqual(el("next").disabled, false);

  el("double-tap").checked = true;
  el("hotkey").apply("Control+F8");
  assert.ok(el("shortcut-hint").textContent.includes("Control+F8"));
  el("hotkey-status").textContent = "Unavailable";
  el("hotkey-clear").click();
  assert.strictEqual(el("hotkey-status").textContent, "");
  assert.strictEqual(el("hotkey").restore(), SETTINGS.hotkey);
  assert.ok(el("shortcut-hint").textContent.includes(SETTINGS.hotkey));

  const current = {
    output: { mode: "paste", restoreClipboard: false },
    updates: {},
    aliases: [{ term: "Ace", heard: ["ays"] }],
    snippets: [{ id: "s1", triggers: ["bye"], content: "Regards" }],
  };
  changed({ previous: SETTINGS, current });
  assert.strictEqual(wizard.baseline.outputMode, "paste-copy");
  wizard.current.cleanup.aliases[0].heard.push("ace");
  wizard.current.snippets[0].triggers.push("done");
  assert.deepStrictEqual(wizard.baseline.aliases[0].heard, ["ays"]);
  assert.deepStrictEqual(wizard.baseline.snippets[0].triggers, ["bye"]);
});

test("wizard: Retry after a failed load keeps the steps inert until the settings arrive", async (t) => {
  t.mock.method(console, "error", () => {});
  let answer = () => Promise.reject(new Error("no handler"));
  const { wizard, el, main, created } = await loadWizard((channel) => answer(channel));
  await settle();
  assert.strictEqual(main.inert, true);
  assert.strictEqual(el("next").disabled, true);
  const retry = created.find((node) => node.textContent === "Retry" && node.listeners.click);
  assert.ok(retry, "the footer offers Retry");

  answer = pending;
  retry.click();
  await settle();
  assert.strictEqual(wizard.current, null, "still loading");
  assert.strictEqual(main.inert, true, "no step answers while the retry loads");
  assert.strictEqual(el("next").disabled, true);
  assert.strictEqual(el("back").disabled, true);
});
