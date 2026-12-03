// Audit M8: user-facing main-process text (hotkey errors and warnings, the
// cleanup and Commands notices) follows the UI language, and a raw error
// message never reaches the user unless it is one of our own fixed messages.
// English output is pinned byte for byte by hotkeys.test.js, pipeline.test.js
// and command-wiring.test.js; this file checks the other side: under another
// locale nothing English leaks through.

const { test } = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const { stubModules } = require("./helpers/stub-modules");
const catalogs = require("../renderer/locales");
const draftRo = require("../renderer/locales/ro.js");
const i18n = require("../main/i18n");
const { describeError } = require("../main/error-text");
const {
  CLEAN_RUNAWAY_MESSAGE,
  CLEAN_EMPTY_MESSAGE,
  cleanBudgetMessage,
  cleanBudgetError,
  cleanupError,
} = require("../main/util/clean-budget");

// The Romanian draft, registered for one test only (as test/i18n.test.js does).
function inRomanian(t) {
  catalogs.ro = draftRo;
  i18n.setLocale("ro");
  t.after(() => {
    i18n.setLocale("en");
    delete catalogs.ro;
  });
}

function loadHotkeys() {
  const hotkeysPath = require.resolve("../main/hotkeys");
  const electronPath = require.resolve("electron", { paths: [path.dirname(hotkeysPath)] });
  const restore = stubModules({ [electronPath]: { globalShortcut: { register: () => true, unregister() {} } } });
  try {
    delete require.cache[hotkeysPath];
    return require(hotkeysPath);
  } finally {
    delete require.cache[hotkeysPath];
    restore();
  }
}

test("describeError: our own coded cleanup failures are keyed; their messages alone are not", () => {
  assert.strictEqual(describeError(cleanupError("CLEANUP_EMPTY")), catalogs.en["error.cleanupEmpty"]);
  assert.strictEqual(describeError(cleanupError("CLEANUP_RUNAWAY")), catalogs.en["error.cleanupRunaway"]);
  assert.strictEqual(
    describeError(cleanupError("CLEANUP_EMPTY")),
    CLEAN_EMPTY_MESSAGE,
    "English is unchanged, byte for byte"
  );
  assert.strictEqual(
    describeError(cleanupError("CLEANUP_RUNAWAY")),
    CLEAN_RUNAWAY_MESSAGE,
    "English is unchanged, byte for byte"
  );
  // By code, never by message: the same words without the code are someone else's.
  assert.strictEqual(describeError(new Error(CLEAN_EMPTY_MESSAGE)), catalogs.en["error.generic"]);
  assert.strictEqual(describeError(new Error(CLEAN_RUNAWAY_MESSAGE)), catalogs.en["error.generic"]);
  assert.strictEqual(
    describeError(new Error("Cleanup returned no usable text: sk-secret")),
    catalogs.en["error.generic"],
    "matched whole, never as a prefix"
  );
});

test("describeError: a cleanup turn that doesn't fit keeps its English text and numbers, and only those", () => {
  for (const args of [
    [5000, 4096],
    [17000, 16384, 16500],
  ]) {
    assert.strictEqual(
      describeError(cleanBudgetError(...args)),
      cleanBudgetMessage(...args),
      "English is unchanged, byte for byte"
    );
  }
  assert.strictEqual(
    describeError(new Error(cleanBudgetMessage(5000, 4096))),
    catalogs.en["error.generic"],
    "the message alone is not classified"
  );
  assert.strictEqual(
    describeError(new Error(`${cleanBudgetMessage(5000, 4096)} <script>`)),
    catalogs.en["error.generic"],
    "anything beyond the template is not ours"
  );
  // Only finite numbers, under the names the key takes.
  const forged = (params) => Object.assign(new Error("x"), { code: "CLEANUP_TOO_LONG", params });
  assert.strictEqual(describeError(forged({ needed: "<script>", available: 4096 })), catalogs.en["error.generic"]);
  assert.strictEqual(describeError(forged({ needed: 5000 })), catalogs.en["error.generic"], "a missing number");
  assert.strictEqual(describeError(forged({ needed: Infinity, available: 4096 })), catalogs.en["error.generic"]);
  assert.strictEqual(describeError(forged(undefined)), catalogs.en["error.generic"]);
  assert.strictEqual(
    describeError(forged({ needed: 5000, available: 4096, extra: "sk-secret" })),
    cleanBudgetMessage(5000, 4096),
    "an unlisted name is ignored"
  );
});

test("Romanian: hotkey errors and warnings name slots and hints in the UI language", (t) => {
  inRomanian(t);
  const hotkeys = loadHotkeys();
  const { registrationHint } = require("../main/util/hotkey-label");
  const clash = hotkeys.commandHotkeyClash({ hotkey: "Alt+F9" }, "Alt+F9");
  assert.match(clash, /este deja folosită de scurtătura de înregistrare/);
  assert.doesNotMatch(clash, /already used|hotkey/);
  assert.strictEqual(hotkeys.commandHotkeyNotice({ enterToStop: true }, "Enter"), draftRo["hotkey.enterToStopSkipped"]);
  assert.strictEqual(registrationHint("linux", false), draftRo["hotkey.hint.inUse"]);
  assert.match(registrationHint("linux", true), /Wayland/);
  assert.doesNotMatch(registrationHint("linux", true), /already/);
  const results = hotkeys.toHotkeyResults({ record: { ok: true, empty: true } });
  assert.strictEqual(results.hotkey.error, draftRo["hotkey.none"]);
});

test("Romanian: keyed errors (a command's missing model, cleanup's fixed messages) are translated", (t) => {
  inRomanian(t);
  assert.strictEqual(describeError({ i18n: { key: "commands.modelMissing" } }), draftRo["commands.modelMissing"]);
  assert.strictEqual(describeError(cleanupError("CLEANUP_EMPTY")), draftRo["error.cleanupEmpty"]);
  assert.match(describeError(cleanBudgetError(5000, 4096)), /^Transcrierea este prea lungă.*~5000.*4096/);
});
