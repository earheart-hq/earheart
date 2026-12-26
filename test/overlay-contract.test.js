// Guards the contract between the overlay renderer script and its markup.
//
// overlay.js binds every element it drives by id at module top level and
// wires the update-prompt buttons with addEventListener before it registers
// overlay:show/hide, the canvas ResizeObserver, the key click handlers and
// the drag implementation — so a dropped or renamed id throws mid-file and
// leaves the card permanently invisible with every mouse control dead, while
// overlay-smoke (which drives the page purely over IPC) stays green. These
// tests parse the files as text — no DOM, no Electron — so a markup redesign
// that breaks the binding contract fails here instead of in the app.

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { createOverlayVm } = require("./helpers/overlay-vm");

const ROOT = path.join(__dirname, "..");
const RENDERER = path.join(ROOT, "renderer");
const html = fs.readFileSync(path.join(RENDERER, "overlay.html"), "utf8");
const js = fs.readFileSync(path.join(RENDERER, "overlay.js"), "utf8");
const css = fs.readFileSync(path.join(RENDERER, "overlay.css"), "utf8");
// The palette (--ink, --accent, …, both schemes) lives in tokens.css, loaded
// before overlay.css; overlay.css declares no colours of its own.
const tokensCss = fs.readFileSync(path.join(RENDERER, "tokens.css"), "utf8");

function rootTokens(source, file) {
  const block = source.match(/:root\s*\{([\s\S]*?)\}/);
  assert.ok(block, `${file} must define a :root block`);
  return new Set([...block[1].matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
}

const htmlIds = new Set([...html.matchAll(/id="([a-z0-9-]+)"/g)].map((m) => m[1]));

test("dictation and Practice load the same live meter before their controllers", () => {
  for (const page of ["overlay", "wizard"]) {
    const markup = fs.readFileSync(path.join(RENDERER, `${page}.html`), "utf8");
    assert.match(markup, /<canvas id="meter"/);
    const meter = markup.indexOf('src="speech-meter.js"');
    assert.ok(meter >= 0 && meter < markup.indexOf(`src="${page}.js"`), page);
  }
});

test("every id overlay.js references exists in overlay.html", () => {
  // Lookups go through the page's typed `$` helper (or getElementById).
  const referenced = new Set([...js.matchAll(/(?:\$|getElementById)\(\s*"([a-z0-9-]+)"\s*\)/g)].map((m) => m[1]));
  // The scan going silently empty must fail too: overlay.js binds ~23 ids.
  assert.ok(referenced.size > 20, `expected >20 referenced ids, got ${referenced.size}`);

  const missing = [...referenced].filter((id) => !htmlIds.has(id)).sort();
  assert.deepStrictEqual(missing, [], `overlay.html is missing ids: ${missing.join(", ")}`);
});

// overlay.js calls into its sibling renderer scripts (transcript.js for the
// two-layer paint, speech-probe.js for the committed-chunk verdict) as plain
// globals. A script tag dropped from the markup, or a file renamed, throws a
// ReferenceError deep inside a commit — the preview goes blank and the final
// pass quietly falls back to a full decode, with overlay-smoke still green.
test("overlay.html loads every sibling script overlay.js calls into", () => {
  const loaded = [...html.matchAll(/<script src="([a-z0-9.-]+)"><\/script>/g)].map((m) => m[1]);
  assert.ok(loaded.includes("overlay.js"), "overlay.html must load overlay.js");

  for (const src of loaded) {
    assert.ok(fs.existsSync(path.join(RENDERER, src)), `overlay.html loads a missing ${src}`);
  }
  // Globals must be defined before overlay.js runs, so their tags come first.
  const helpers = loaded.slice(0, loaded.indexOf("overlay.js"));
  for (const { file, fn } of [
    { file: "chunk-boundary.js", fn: "quietestOffset" },
    { file: "microphone.js", fn: "microphoneConstraints" },
    { file: "mic-policy.js", fn: "resolveMicrophone" },
    { file: "record-cues.js", fn: "cueStep" },
    { file: "record-cues.js", fn: "ingestPost" },
    { file: "transcript.js", fn: "reconcileTranscript" },
    { file: "speech-probe.js", fn: "chunkSpeechVerdict" },
  ]) {
    assert.ok(new RegExp(`\\b${fn}\\(`).test(js), `overlay.js should call ${fn}()`);
    assert.ok(helpers.includes(file), `overlay.html must load ${file} before overlay.js`);
  }
});

test("overlay.css keeps the [hidden]-always-wins rule", () => {
  // overlay.js toggles the update prompt, its bar, its action pills and the
  // transcript through the hidden attribute; components that set their own
  // display (flex rows, the pills) would override it without this rule.
  // Identical whitespace-tolerant match to settings-contract's version.
  assert.match(
    css.replace(/\s+/g, " "),
    /\[hidden\]\s*\{\s*(?:\/\*[^*]*\*\/\s*)?display:\s*none\s*!important/,
    "overlay.css must keep [hidden] { display: none !important }"
  );
});

test("the update overflow note uses readable secondary text", () => {
  const rule = css.match(/#update-notes li\.more\s*\{([^}]*)\}/);
  assert.ok(rule, "the update overflow note keeps an explicit style");
  assert.match(rule[1], /color:\s*var\(--text-dim\)/);
  assert.doesNotMatch(rule[1], /text-faint/);
});

test("every var() overlay.css uses is defined in tokens.css or its own :root", () => {
  // overlay.css sees the palette from tokens.css plus any non-colour tokens
  // of its own :root (none today) — never settings.css, so it is not checked
  // against settings.css.
  // Regexes mirror settings-contract's: digits allowed in token names, and
  // `var(--x` without requiring the closing paren so fallbacks still match.
  const defined = new Set([
    ...rootTokens(tokensCss, "tokens.css"),
    ...(/:root\s*\{/.test(css) ? rootTokens(css, "overlay.css") : []),
  ]);
  const used = new Set([...css.matchAll(/var\((--[a-z0-9-]+)/g)].map((m) => m[1]));
  const undefinedVars = [...used].filter((v) => !defined.has(v)).sort();
  assert.deepStrictEqual(undefinedVars, [], `overlay.css uses undefined tokens: ${undefinedVars.join(", ")}`);
});

test("overlay.html loads tokens.css before overlay.css", () => {
  const tokensAt = html.indexOf('href="tokens.css"');
  const sheetAt = html.indexOf('href="overlay.css"');
  assert.ok(tokensAt !== -1, "overlay.html must load tokens.css");
  assert.ok(sheetAt > tokensAt, "tokens.css must load before overlay.css");
});

test("the shared palette is declared only in tokens.css", () => {
  // A token redeclared in a page sheet silently overrides tokens.css and
  // re-opens the two-copies drift this file exists to prevent.
  const shared = rootTokens(tokensCss, "tokens.css");
  assert.ok(shared.has("--ink") && shared.has("--accent"), "tokens.css must declare --ink and --accent");
  const settingsCss = fs.readFileSync(path.join(RENDERER, "settings.css"), "utf8");
  const wizardCss = fs.readFileSync(path.join(RENDERER, "wizard.css"), "utf8");
  const correctionCss = fs.readFileSync(path.join(RENDERER, "correction.css"), "utf8");
  for (const [file, source] of [
    ["overlay.css", css],
    ["settings.css", settingsCss],
    ["wizard.css", wizardCss],
    ["correction.css", correctionCss],
  ]) {
    const redeclared = [...source.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]).filter((t) => shared.has(t));
    assert.deepStrictEqual(redeclared, [], `${file} redeclares shared tokens: ${redeclared.join(", ")}`);
  }
});

test("reduced motion keeps the warming/paused dot distinction", () => {
  // Under prefers-reduced-motion the status dot's pulse is stilled, and the
  // pulse is the only thing separating "warming up" from "paused" (both are
  // hollow coral rings). The 55%-opacity substitute is that contract's only
  // survivor without motion — a future edit to the reduce block must not
  // silently drop it.
  // Non-greedy to the block's own column-0 closing brace, so a rule added
  // AFTER the media query can't smuggle the assertion outside the block.
  const reduce = css.match(/@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/);
  assert.ok(reduce, "overlay.css must keep a prefers-reduced-motion block");
  const flat = reduce[1].replace(/\s+/g, " ");
  assert.ok(
    flat.includes('[data-status="starting"] #status-dot { opacity: 0.55'),
    "the reduce block must dim the warming dot so it stays distinct from paused"
  );
});

// The colour constants duplicated outside CSS (the framed windows' native ink)
// and the overlay canvas reading --accent are pinned per palette in
// test/theme-contract.test.js.

test("the overlay and the decode splitter share one silence level", () => {
  // The overlay commits a live chunk at a pause below QUIET_RMS, and
  // main/util/split-silence.js cuts decodes at pauses below its own copy of
  // it (overlay.js is a DOM script with nothing to import). Tuning one alone
  // would split live and final pause policy without any other test noticing.
  // Read from the running page, so how the constant is written doesn't matter.
  const rig = createOverlayVm();
  const { QUIET_RMS } = require("../main/util/split-silence");
  assert.strictEqual(rig.eval("QUIET_RMS"), QUIET_RMS);
});

// A live take in the real overlay page, with stable nodes per id.
async function liveTake(t, sid, maxSeconds = 30) {
  const rig = createOverlayVm({ elements: true });
  t.after(() => rig.send("record:cancel"));
  rig.send("record:start", { sid, maxSeconds, livePreview: { enabled: false } });
  await rig.settle();
  rig.pump(8);
  rig.deliver();
  await rig.settle();
  return rig;
}

// What the page told main from `from` on, in a realm-neutral form (the VM's
// objects have their own prototypes); audio as its byte length.
function sentSince(rig, from) {
  const replacer = (_key, value) => (value?.byteLength !== undefined ? `bytes:${value.byteLength}` : value);
  return rig.sent.slice(from).map(({ channel, payload }) => `${channel} ${JSON.stringify(payload ?? null, replacer)}`);
}

// The max-recording cap arrives over IPC and arms the stop timer at the first
// samples. A non-positive cap fired the instant "Listening…" appeared and an
// absurd one never fired (#210): anything unusable takes the 600 s default.
// The validator's own cases run in settings-contract.test.js, beside the field
// range it must match.
test("record:start's cap stops the take on time, and an unusable one takes the default", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [maxSeconds, stopsAt] of [
    [30, 30],
    [-5, 600],
    [0, 600],
    [99999, 600],
  ]) {
    const rig = await liveTake(t, 500 + stopsAt, maxSeconds);
    const stopped = async (ms) => {
      t.mock.timers.tick(ms);
      rig.deliver();
      await rig.settle();
      return rig.messages("audio:captured").length > 0;
    };
    assert.strictEqual(
      await stopped(stopsAt * 1000 - 1),
      false,
      `cap ${maxSeconds}: still recording before ${stopsAt} s`
    );
    assert.strictEqual(await stopped(1), true, `cap ${maxSeconds}: stopped at ${stopsAt} s`);
  }
});

const { KEYBOARD_ROUTES, PANEL_ROUTES } = require("./helpers/keyboard-routes");

// Each overlay key's keyboard route (test/helpers/keyboard-routes.js), overlay
// side: the key set is the route table's, a click and main's push do the same
// thing to a live take, and Settings edits the hotkey bound to it. The other
// links (pipeline entry → channel, hotkey and flag → entry) are exercised in
// pipeline.test.js and main-lifecycle.test.js.
test("every overlay dictation key has a keyboard route", () => {
  const settingsHtml = fs.readFileSync(path.join(ROOT, "renderer", "settings.html"), "utf8");
  const { DEFAULTS } = require("../main/settings");
  // Panel actions (the update card, a failed take's recovery row) aren't
  // dictation keys; their own keyboard routes are pinned in PANEL_ROUTES.
  const keys = [...html.matchAll(/<button [^>]*\bid="([a-z-]+)"/g)]
    .map((m) => m[1])
    .filter((id) => !id.startsWith("update-") && !id.startsWith("take-"));
  assert.deepStrictEqual(
    keys.sort(),
    Object.keys(KEYBOARD_ROUTES).sort(),
    "a new overlay key needs a keyboard route in test/helpers/keyboard-routes.js"
  );
  for (const route of Object.values(KEYBOARD_ROUTES)) {
    assert.ok(Object.hasOwn(DEFAULTS, route.setting), `settings must default ${route.setting}`);
    assert.match(settingsHtml, new RegExp(`<input id="${route.field}"`), `Settings must edit ${route.setting}`);
  }
});

for (const [id, route] of Object.entries(KEYBOARD_ROUTES)) {
  test(`#${id}'s click and main's ${route.channel} do the same to a live take`, async (t) => {
    const effects = [];
    for (const act of [(rig) => rig.click(id), (rig) => rig.send(route.channel)]) {
      const rig = await liveTake(t, 700);
      const from = rig.sent.length;
      act(rig);
      rig.deliver();
      await rig.settle();
      effects.push(sentSince(rig, from));
    }
    assert.ok(effects[0].length > 0, `#${id}'s click must act on the take`);
    assert.deepStrictEqual(effects[1], effects[0], `${route.channel} must run what #${id}'s click runs`);
  });
}

test("a failed take's Retry and Discard send their pipeline channel", () => {
  const ids = [...html.matchAll(/<button [^>]*\bid="(take-[a-z-]+)"/g)].map((m) => m[1]);
  assert.deepStrictEqual(
    ids.sort(),
    Object.keys(PANEL_ROUTES).sort(),
    "a new take- button needs a route in PANEL_ROUTES"
  );
  for (const [id, route] of Object.entries(PANEL_ROUTES)) {
    const rig = createOverlayVm({ elements: true });
    rig.send("pipeline:status", { status: "error", detail: { failedTake: { expiresInSec: 120 } } });
    assert.strictEqual(rig.element("take-actions").hidden, false, "the error card offers the take");
    const from = rig.sent.length;
    rig.click(id);
    assert.deepStrictEqual(
      rig.sent.slice(from).map((m) => m.channel),
      [route.channel],
      `#${id} must send ${route.channel}`
    );
    assert.strictEqual(rig.element("take-actions").hidden, true, "the row goes once clicked");
  }
});

// The error card, rendered by the real page: the wording must describe the
// remaining lifetime, not round a few seconds up to a minute.
test("the failed-take card does not promise a minute when less remains", () => {
  const card = (failedTake, platform) => {
    const rig = createOverlayVm({ elements: true, platform });
    rig.send("pipeline:status", { status: "error", detail: { failedTake } });
    return { note: rig.element("take-note"), actions: rig.element("take-actions"), cancel: rig.element("cancel") };
  };
  for (const [seconds, duration] of [
    [5, "less than a minute"],
    [59, "less than a minute"],
    [60, "1 min"],
    [120, "2 min"],
  ]) {
    for (const earlier of [false, true]) {
      const { note, actions } = card({ expiresInSec: seconds, earlier });
      assert.strictEqual(note.textContent, `${earlier ? "Earlier recording" : "Recording"} kept for ${duration}`);
      assert.strictEqual(actions.hidden, false);
    }
  }
  // The ✕ says where the recording stays: the tray menu, or on macOS the menu bar icon.
  for (const [platform, place] of [
    ["linux", "tray menu"],
    ["win32", "tray menu"],
    ["darwin", "menu bar icon"],
  ]) {
    const { cancel } = card({ expiresInSec: 120 }, platform);
    assert.match(cancel.title, new RegExp(place), platform);
  }
});
