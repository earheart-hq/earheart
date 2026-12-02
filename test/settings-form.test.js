// renderer/forms/settings-form.js: the Settings form's unsaved-edit helpers
// and its hotkey Save result (epic #427 M1, M2, L1). An ES module, so it is
// imported once before the tests run.

const { test, before } = require("node:test");
const assert = require("node:assert");
let hotkeyFailures, hotkeySaveMessage, unsavedEdits, withEdits, editableSettings;
before(async () => {
  ({ hotkeyFailures, hotkeySaveMessage, unsavedEdits, withEdits, editableSettings } = await import(
    "../renderer/forms/settings-form.js"
  ));
});
const { createTranslator } = require("../renderer/i18n");

const { t } = createTranslator({ locale: "en" });

test("a voice command hotkey that failed to register is a failure, named as such (L1)", () => {
  const result = {
    hotkey: { ok: true },
    pauseHotkey: { ok: true },
    discardHotkey: { ok: true },
    correctHotkey: { ok: true },
    paletteHotkey: { ok: true },
    commandsHotkey: { ok: false, error: "taken" },
  };
  const failures = hotkeyFailures(result);
  assert.deepStrictEqual(
    failures.map((slot) => slot.key),
    ["commandsHotkey"]
  );
  assert.strictEqual(failures[0].core, false, "it stays saved, so the form is not left unsaved");
  assert.strictEqual(hotkeySaveMessage(failures, t), "Saved, but the voice command hotkey could not be registered");
});

test("missing slots (an older main) count as fine; several failures get one message", () => {
  assert.deepStrictEqual(hotkeyFailures({ hotkey: { ok: true } }), []);
  const failures = hotkeyFailures({ hotkey: { ok: false }, pauseHotkey: { ok: false } });
  assert.deepStrictEqual(
    failures.map((slot) => slot.core),
    [true, true]
  );
  assert.strictEqual(hotkeySaveMessage(failures, t), "Saved, but the hotkeys could not be changed");
  assert.strictEqual(
    hotkeySaveMessage(hotkeyFailures({ paletteHotkey: { ok: false } }), t),
    "Saved, but the Commands hotkey could not be registered"
  );
});

// M1: the hotkeys live only in `current`; a reload from disk must not drop
// the one the user captured but has not saved.
test("unsavedEdits finds the hotkeys edited since the last load, and withEdits writes them back", () => {
  const clean = { hotkey: "F8", pauseHotkey: "", commands: { hotkey: "", engine: "builtin" } };
  const edited = { hotkey: "F9", pauseHotkey: "", commands: { hotkey: "F10", engine: "builtin" } };
  const edits = unsavedEdits(clean, edited);
  assert.deepStrictEqual(edits, [
    [["hotkey"], "F9"],
    [["commands", "hotkey"], "F10"],
  ]);
  const reloaded = { hotkey: "F7", pauseHotkey: "F6", commands: { hotkey: "", engine: "remote" } };
  const out = withEdits(reloaded, edits);
  assert.deepStrictEqual(out, { hotkey: "F9", pauseHotkey: "F6", commands: { hotkey: "F10", engine: "remote" } });
  assert.strictEqual(reloaded.hotkey, "F7", "the reloaded settings are not mutated");
  assert.deepStrictEqual(unsavedEdits(clean, clean), []);
});

test("editableSettings ignores the fields only main writes", () => {
  const base = {
    hotkey: "F8",
    overlay: { x: 1 },
    customModels: [],
    updates: { autoCheck: true, skippedVersion: "1.0", lastSeenVersion: "1.0" },
    cleanup: { model: "m", promptOfferDecided: "a" },
  };
  const moved = {
    ...base,
    overlay: { x: 2 },
    customModels: [{ id: "x" }],
    updates: { autoCheck: true, skippedVersion: "2.0" },
    cleanup: { model: "m", promptOfferDecided: "b" },
  };
  assert.deepStrictEqual(editableSettings(moved), editableSettings(base));
  assert.notDeepStrictEqual(editableSettings({ ...base, hotkey: "F9" }), editableSettings(base));
  assert.notDeepStrictEqual(
    editableSettings({ ...base, updates: { ...base.updates, autoCheck: false } }),
    editableSettings(base)
  );
});
