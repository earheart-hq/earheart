// UI localization (#349): locale resolution, the message formatter, catalog
// hygiene and the main-side controller. Synthetic catalogs stand in for a
// second language so the fallback paths are tested independently of shipped
// translations.

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const core = require("../renderer/i18n");
const catalogs = require("../renderer/locales");

const RENDERER = path.join(__dirname, "..", "renderer");
// Every window's page: each loads the i18n client and is scanned for copy.
const PAGES = fs.readdirSync(RENDERER).filter((f) => f.endsWith(".html"));
const SYNTH = ["en", "ro", "pt-BR"];

test("resolveLocale: override, exact, parent and fallback", () => {
  const r = (o) => core.resolveLocale({ supported: SYNTH, ...o });
  assert.equal(r({ override: "ro", system: ["en-US"] }), "ro");
  assert.equal(r({ override: "system", system: ["ro-RO", "en"] }), "ro");
  assert.equal(r({ system: ["pt-BR"] }), "pt-BR");
  assert.equal(r({ system: ["pt-PT", "en"] }), "en", "pt-PT has no exact/parent among [pt-BR]");
  assert.equal(r({ system: ["de-DE", "ro_MD"] }), "ro", "skips unsupported, canonicalizes ro_MD, parent match");
  assert.equal(r({ system: ["de", "fr"] }), "en");
  assert.equal(r({ override: "xx", system: ["ro"] }), "ro", "unsupported override behaves as system");
  assert.equal(r({ override: "!!bad!!", system: [] }), "en");
  assert.equal(r({ system: "ro" }), "en", "non-array system list is ignored");
  assert.equal(r({ system: [null, 5, "", "RO"] }), "ro");
});

test("normalizePreference keeps only system or a shipped tag", () => {
  assert.equal(core.normalizePreference("system", SYNTH), "system");
  assert.equal(core.normalizePreference("ro", SYNTH), "ro");
  assert.equal(core.normalizePreference("klingon", SYNTH), "system");
  assert.equal(core.normalizePreference(undefined, SYNTH), "system");
  assert.equal(core.normalizePreference({}, SYNTH), "system");
});

const cat = {
  en: {
    hi: "Hello {name}",
    files: { one: "{count} file", other: "{count} files" },
    only: "English only",
    twice: "{a}-{a}",
  },
  ro: {
    hi: "Salut {name}",
    files: { one: "{count} fișier", few: "{count} fișiere", other: "{count} de fișiere" },
    broken: { one: "x" }, // no `other`: invalid
  },
};

test("translator: interpolation, plurals per locale, fallback to English", () => {
  const ro = core.createTranslator({ locale: "ro", catalogs: cat });
  assert.equal(ro.t("hi", { name: "Ana" }), "Salut Ana");
  assert.equal(ro.t("files", { count: 1 }), "1 fișier");
  assert.equal(ro.t("files", { count: 3 }), "3 fișiere");
  assert.equal(ro.t("files", { count: 20 }), "20 de fișiere");
  assert.equal(ro.t("only"), "English only", "missing entry falls back to English");
  const en = core.createTranslator({ locale: "en", catalogs: cat });
  assert.equal(en.t("files", { count: 1 }), "1 file");
  assert.equal(en.t("files", { count: 0 }), "0 files");
  assert.equal(en.t("files", { count: 1234 }), "1,234 files");
});

test("translator: fallback entries use English plural rules", () => {
  const missingFew = { en: cat.en, ro: { files: { other: "{count} de fișiere" } } };
  const ro = core.createTranslator({ locale: "ro", catalogs: missingFew });
  assert.equal(ro.t("files", { count: 3 }), "3 de fișiere", "`other` covers a missing category");
  const broken = core.createTranslator({
    locale: "ro",
    catalogs: { en: { b: { one: "{count} item", other: "{count} items" } }, ro: { b: { one: "x" } } },
  });
  assert.equal(broken.t("b", { count: 1 }), "1 item");
  assert.equal(broken.t("b", { count: 2 }), "2 items");
});

test("translator: unknown key is readable and reported; unsupported locale is English", () => {
  const seen = [];
  const t = core.createTranslator({ locale: "ro", catalogs: cat, onMissing: (k, l) => seen.push([k, l]) });
  assert.equal(t.t("nope.key"), core.GENERIC_MISSING);
  assert.ok(seen.some(([k]) => k === "nope.key"));
  assert.equal(core.createTranslator({ locale: "zz", catalogs: cat }).locale, "en");
});

test("translator: missing, null and hostile parameters", () => {
  const { t } = core.createTranslator({ locale: "en", catalogs: cat });
  assert.equal(t("hi"), "Hello ");
  assert.equal(t("hi", { name: null }), "Hello ");
  assert.equal(t("hi", null), "Hello ");
  assert.equal(t("hi", { name: "{name}" }), "Hello {name}", "values are not re-expanded");
  assert.equal(t("twice", { a: "{a}" }), "{a}-{a}");
  assert.equal(
    t("hi", { name: "<img src=x onerror=alert(1)>" }),
    "Hello <img src=x onerror=alert(1)>",
    "inserted as plain text"
  );
  assert.equal(t("hi", { name: "$&$1" }), "Hello $&$1", "no replacement-pattern expansion");
  assert.equal(t("hi", { constructor: "x", name: "ok" }), "Hello ok");
});

test("applyDom writes text and attributes without parsing HTML", () => {
  const attrs = {};
  const el = (dataset) => ({
    dataset,
    textContent: "",
    setAttribute: (k, v) => {
      attrs[k] = v;
    },
  });
  const a = el({ i18n: "k" });
  const b = el({ i18nAttr: "aria-label:k; title:k" });
  const rootEl = {
    querySelectorAll: (sel) => (sel === "[data-i18n]" ? [a] : [b]),
  };
  core.applyDom(rootEl, (key) => `<b>${key}</b>`);
  assert.equal(a.textContent, "<b>k</b>");
  assert.equal(attrs["aria-label"], "<b>k</b>");
  assert.equal(attrs.title, "<b>k</b>");
});

// ---- shipped catalogs ----

test("every locale file is registered in index.js and loaded by each page", () => {
  const all = fs.readdirSync(path.join(RENDERER, "locales")).filter((f) => f.endsWith(".js") && f !== "index.js");
  // A draft awaiting review stays out of the registry and the pages (see ro.js).
  const drafts = all.filter((f) =>
    fs.readFileSync(path.join(RENDERER, "locales", f), "utf8").includes("NOT REGISTERED")
  );
  const files = all.filter((f) => !drafts.includes(f));
  assert.deepEqual(files.map((f) => f.slice(0, -3)).sort(), Object.keys(catalogs).sort());
  for (const f of drafts) {
    const html = fs.readFileSync(path.join(RENDERER, "settings.html"), "utf8");
    assert.ok(!html.includes(`locales/${f}`), `${f} is a draft and must not be loaded by the pages`);
  }
  for (const page of PAGES) {
    const html = fs.readFileSync(path.join(RENDERER, page), "utf8");
    for (const f of files) assert.ok(html.includes(`src="locales/${f}"`), `${page}.html loads locales/${f}`);
    assert.ok(html.indexOf("i18n.js") < html.indexOf("i18n-client.js"));
  }
});

// The unreviewed Romanian draft is checked like a shipped catalog, but is only
// registered temporarily, inside a test.
const draftRo = require("../renderer/locales/ro.js");

test("catalogs match English: keys, placeholders and plural shape", () => {
  const en = catalogs.en;
  for (const [tag, catalog] of Object.entries({ ...catalogs, ro: draftRo })) {
    assert.equal(typeof catalog["meta.name"], "string", `${tag} names itself`);
    for (const [key, entry] of Object.entries(catalog)) {
      assert.ok(core.validEntry(entry), `${tag}:${key} is a string or has \`other\``);
      assert.ok(Object.hasOwn(en, key), `${tag}:${key} is not in English (extra key)`);
      if (typeof entry === "object") {
        for (const c of Object.keys(entry))
          assert.ok(core.PLURAL_CATEGORIES.includes(c), `${tag}:${key} category ${c}`);
      }
      if (tag === "en") continue;
      assert.deepEqual(
        [...core.placeholdersOf(entry)].sort(),
        [...core.placeholdersOf(en[key])].sort(),
        `${tag}:${key} uses the same placeholders as English`
      );
    }
    if (tag === "en") continue;
    for (const key of Object.keys(en)) assert.ok(Object.hasOwn(catalog, key), `${tag} is missing ${key}`);
  }
});

test("English plural entries cover the categories English uses", () => {
  for (const [key, entry] of Object.entries(catalogs.en)) {
    if (typeof entry !== "object") continue;
    assert.ok(entry.one && entry.other, `en:${key} needs one and other`);
  }
});

test("every key used by the code exists in English", () => {
  const used = new Set();
  const scan = (file) => {
    const src = fs.readFileSync(file, "utf8");
    for (const m of src.matchAll(/\bt\(\s*"([a-zA-Z][\w.]*)"/g)) used.add(m[1]);
    for (const m of src.matchAll(/labelKey: "([\w.]+)"/g)) used.add(m[1]);
    for (const m of src.matchAll(/data-i18n(?:-attr)?="(?:[a-z-]+:)?([\w.]+)"/g)) used.add(m[1]);
  };
  for (const dir of ["main", "renderer"]) {
    // Recursive: renderer/settings/*.js and main/*/ use keys too.
    for (const f of fs.readdirSync(path.join(__dirname, "..", dir), { recursive: true })) {
      if (/\.(js|html)$/.test(f) && !f.startsWith("locales")) scan(path.join(__dirname, "..", dir, f));
    }
  }
  for (const key of used) assert.ok(Object.hasOwn(catalogs.en, key), `used key ${key} missing from en`);
});

// Keys the code builds at run time from a prefix, so no literal names them.
// Each entry is a prefix with the place that builds it; add one only for a
// real template, never to park a key nothing uses.
const DYNAMIC_KEY_PREFIXES = [
  "hotkey.slot.", // main/hotkeys.js slotName: `hotkey.slot.${label}`
];

test("every key in English is used by the code (no dead catalog entries)", () => {
  const sources = [path.join(__dirname, "..", "preload.js")];
  for (const dir of ["main", "renderer"]) {
    for (const f of fs.readdirSync(path.join(__dirname, "..", dir), { recursive: true })) {
      if (/\.(js|html)$/.test(f) && !f.startsWith("locales")) sources.push(path.join(__dirname, "..", dir, f));
    }
  }
  const all = sources.map((file) => fs.readFileSync(file, "utf8")).join("\n");
  const used = new Set();
  // A key named in code: t("…"), an error-code table, a labelKey…
  for (const m of all.matchAll(/["'`]([a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9_-]+)+)["'`]/g)) used.add(m[1]);
  for (const m of all.matchAll(/data-i18n="([^"]+)"/g)) used.add(m[1]);
  for (const m of all.matchAll(/data-i18n-attr="([^"]+)"/g)) {
    for (const pair of m[1].split(";")) used.add(pair.split(":").slice(1).join(":").trim());
  }
  // Every allowlisted prefix must still be built somewhere.
  for (const prefix of DYNAMIC_KEY_PREFIXES) {
    assert.ok(all.includes(`\`${prefix}\${`), `allowlisted prefix ${prefix} is no longer built in code`);
  }
  const unused = Object.keys(catalogs.en).filter(
    (key) => key !== "meta.name" && !used.has(key) && !DYNAMIC_KEY_PREFIXES.some((p) => key.startsWith(p))
  );
  assert.deepEqual(unused, [], "remove unused keys from every catalog (en.js, ro.js)");
});

// ---- page coverage ----

const { untranslated } = require("./helpers/html-text");
// Visible strings that are not copy: the brand, key names, sample values and
// parameter names. <code>/<kbd> content (commands, paths, keys) and text with
// no letters ("—", "0:03", "→") are exempt by rule below.
const NOT_COPY = new Set([
  "Earheart", // the brand, alone
  "Esc", // a key name (palette Close button; its accessible name is translated)
  "https://api.example.com/v1",
  "llama3.2", // sample URL and model name
  "{{clipboard}}",
  "{{date}}",
  "{{time}}",
  "{{timezone}}", // snippet tags, inserted literally
  "top-p",
  "top-k",
  "min-p", // sampling parameter names
]);

test("every page's visible text goes through i18n (data-i18n / data-i18n-attr)", () => {
  for (const page of PAGES) {
    const html = fs.readFileSync(path.join(RENDERER, page), "utf8");
    const exemptTags = new Set(["code", "kbd"]);
    const missing = untranslated(html).filter(
      (item) =>
        /\p{L}/u.test(item.text) && !NOT_COPY.has(item.text) && !(item.kind === "text" && exemptTags.has(item.tag))
    );
    assert.deepEqual(
      missing.map((m) => `${page}:${m.line} ${m.kind} ${JSON.stringify(m.text)}`),
      [],
      "tag it with data-i18n (text) or data-i18n-attr (attributes), with the key in locales/en.js"
    );
  }
});

test("the coverage scan sees text, attributes and mixed content", () => {
  const found = untranslated(`<p>Hello <code>x</code> <span data-i18n="k">ok</span></p>
    <input placeholder="Type" data-i18n-attr="title:k" title="t" /><b aria-label="Name">x</b><script>"no"</script>`);
  assert.deepEqual(
    found.map((f) => `${f.kind}:${f.text}`),
    ["text:Hello", "text:x", "placeholder:Type", "aria-label:Name", "text:x"]
  );
});

test("data-i18n is only on elements without child elements (textContent would erase them)", () => {
  for (const page of PAGES) {
    const html = fs.readFileSync(path.join(RENDERER, page), "utf8").replace(/<!--[\s\S]*?-->/g, "");
    for (const m of html.matchAll(/<([a-z][\w-]*)\b[^>]*\sdata-i18n="[^"]*"[^>]*>([\s\S]*?)<\/\1>/g)) {
      assert.ok(!/<[a-z]/i.test(m[2]), `${page}: <${m[1]} data-i18n> wraps markup: ${m[0].slice(0, 120)}`);
    }
  }
});

// ---- main controller ----

test("main controller: binds to settings, bumps rev, notifies only on change", () => {
  const i18n = require("../main/i18n");
  const listeners = [];
  const settings = {
    cfg: { uiLanguage: "system" },
    get() {
      return this.cfg;
    },
    onChanged(fn) {
      listeners.push(fn);
    },
  };
  i18n.bind({ settings, systemLanguages: () => ["de", "en"] });
  assert.equal(i18n.getLocale(), "en");
  const events = [];
  const off = i18n.onChange((s) => events.push(s));
  const before = i18n.snapshot().rev;
  listeners[0]({ current: { uiLanguage: "system" } });
  listeners[0]({ current: { uiLanguage: "klingon" } });
  assert.equal(events.length, 0, "no change, no event");
  assert.equal(i18n.snapshot().rev, before);
  assert.equal(i18n.t("tray.start"), "Start dictation");
  off();
});

test("a locale change reaches notices and listeners; missing entries fall back to English (#349)", (t) => {
  const locales = require("../renderer/locales");
  const i18n = require("../main/i18n");
  const notices = require("../main/setup-notices");
  // A synthetic catalog, not a shipped translation: one entry translated.
  locales.xx = { "meta.name": "Test", "notice.ready.title": "[xx] Ready" };
  t.after(() => {
    i18n.setLocale("en");
    delete locales.xx;
  });

  const events = [];
  const off = i18n.onChange((s) => events.push(s));
  t.after(off);
  const rev = i18n.snapshot().rev;
  assert.equal(i18n.setLocale("xx"), true);
  assert.equal(i18n.getLocale(), "xx");
  assert.equal(events.length, 1);
  assert.ok(events[0].rev > rev);
  assert.equal(i18n.setLocale("xx"), false, "same locale: no event");

  const ready = notices.readyNotice("CommandOrControl+Shift+Space");
  assert.equal(ready.title, "[xx] Ready");
  assert.match(ready.body, /^Press .* to dictate\.$/, "untranslated body falls back to English with its parameter");
  assert.equal(notices.sttNotReadyNotice({ reason: "missing", label: "Parakeet" }).body.includes("Parakeet"), true);

  i18n.setLocale("zz-unsupported");
  assert.equal(i18n.getLocale(), "en", "an unknown locale resolves to English");
});

test("service errors carry a key and clipped scalar params, never a response body (#349)", async () => {
  const { requestJson } = require("../main/services/transport-error");
  const { describeError } = require("../main/error-text");
  const SECRET = "sk-sentinel-secret";
  const realFetch = global.fetch;
  try {
    for (const [make, expectKey, pattern] of [
      [
        async () => ({ ok: false, status: 401, json: async () => ({ error: SECRET }) }),
        "error.serviceAuth",
        /401.*API key/,
      ],
      [async () => ({ ok: false, status: 500, text: async () => SECRET }), "error.serviceStatus", /Speech error 500$/],
      [
        async () => ({
          ok: true,
          json: async () => {
            throw new SyntaxError(`Unexpected token ${SECRET}`);
          },
        }),
        "error.serviceBadReply",
        /isn't JSON/,
      ],
      [
        async () => {
          throw new TypeError(`fetch failed ${SECRET}`);
        },
        "error.serviceUnreachable",
        /Couldn't reach api\.example\.test/,
      ],
    ]) {
      global.fetch = make;
      const err = await requestJson("https://api.example.test/v1/x", {}, { service: "Speech", timeoutMs: 1000 }).catch(
        (e) => e
      );
      assert.equal(err.i18n.key, expectKey);
      const text = describeError(err);
      assert.match(text, pattern);
      assert.ok(!text.includes(SECRET) && !JSON.stringify(err.i18n).includes(SECRET));
    }
  } finally {
    global.fetch = realFetch;
  }
  assert.equal(describeError(new Error(`leak ${SECRET}`)), catalogs.en["error.generic"]);
  assert.equal(describeError({ i18n: { key: "error.notAllowlisted", params: {} } }), catalogs.en["error.generic"]);
  assert.equal(describeError(null), catalogs.en["error.generic"]);
});

test("Romanian (draft catalog): system and override selection, plurals and fallback (#349)", (t) => {
  const i18n = require("../main/i18n");
  const notices = require("../main/setup-notices");
  const registry = require("../renderer/locales");
  registry.ro = draftRo; // registered for this test only
  t.after(() => {
    i18n.setLocale("en");
    delete registry.ro;
  });
  const r = (o) => core.resolveLocale(o);
  assert.equal(r({ system: ["ro-RO", "en-US"] }), "ro");
  assert.equal(r({ system: ["de", "ro_MD"] }), "ro");
  assert.equal(r({ system: ["fr-FR"] }), "en");
  assert.equal(r({ override: "ro", system: ["en-US"] }), "ro");
  assert.equal(r({ override: "en", system: ["ro"] }), "en", "an explicit English override wins over a Romanian OS");

  const ro = core.createTranslator({ locale: "ro", catalogs: { ...catalogs, ro: draftRo } });
  assert.equal(ro.t("pipeline.minutes", { count: 1 }), "1 minut");
  assert.equal(ro.t("pipeline.minutes", { count: 3 }), "3 minute");
  assert.equal(ro.t("pipeline.minutes", { count: 20 }), "20 de minute");
  assert.equal(ro.t("overlay.retrying", { attempt: 2, of: 3 }), "Se reîncearcă (încercarea 2 din 3)…");
  // Literal content is never translated: the model name passes through as given.
  assert.match(ro.t("notice.sttMissing.body", { model: "Parakeet <b>" }), /„Parakeet <b>”/);

  i18n.setLocale("ro");
  assert.equal(i18n.t("tray.quit"), "Închide Earheart");
  assert.equal(
    notices.readyNotice("").body,
    process.platform === "darwin"
      ? "Fă clic pe pictograma Earheart din bara de meniu pentru a începe."
      : "Deschide meniul din bara de sistem pentru a începe."
  );
  // Dictation settings are not part of the UI catalog.
  assert.ok(!Object.keys(draftRo).some((k) => /^(stt|cleanup)\./.test(k)));
});

test("every download and Hugging Face error code has its text in every catalog, with the same placeholders", () => {
  const { describeError } = require("../main/error-text");
  const keys = {
    DOWNLOAD_UNREACHABLE: "error.downloadUnreachable",
    DOWNLOAD_HTTP: "error.downloadHttp",
    DOWNLOAD_CHECKSUM: "error.downloadChecksum",
    HF_GATED: "error.hfGated",
    HF_NOT_FOUND: "error.hfNotFound",
    HF_RATE_LIMITED: "error.hfRateLimited",
    HF_HTTP: "error.hfHttp",
  };
  const placeholders = (s) => [...String(s).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  for (const [code, key] of Object.entries(keys)) {
    for (const [tag, catalog] of Object.entries({ ...catalogs, ro: draftRo })) {
      assert.ok(typeof catalog[key] === "string" && catalog[key], `${tag} is missing ${key}`);
      assert.deepEqual(placeholders(catalog[key]), placeholders(catalogs.en[key]), `${tag}:${key}`);
    }
    const text = describeError(Object.assign(new Error("raw"), { code, params: { status: 503 } }));
    assert.equal(text, core.createTranslator({ locale: "en" }).t(key, { status: "503" }), code);
  }
  // A status that isn't a number is not ours: the generic text.
  const odd = Object.assign(new Error("raw"), { code: "DOWNLOAD_HTTP", params: { status: "<b>" } });
  assert.equal(describeError(odd), catalogs.en["error.generic"]);
});

// Every code a window is told about by its key (CODE_KEYS), and every key an
// error may carry (KEYS): each has its text in every catalog, the draft
// included, with exactly the placeholders it is given. Nothing reaches a
// window in English only.
test("every error code and error key main words has its text in every catalog, with its placeholders", () => {
  const { describeError, CODE_KEYS, KEYS, SHOWN_AS_THROWN } = require("../main/error-text");
  const placeholders = (entry) => [...core.placeholdersOf(entry)].sort();
  const all = { ...catalogs, ro: draftRo };
  // The codes a window used to get main's English for, each now keyed.
  const userFacing = [
    "MODEL_IN_USE",
    "MODEL_UNAVAILABLE",
    "MODEL_BUSY",
    "SAVED_KEY_ELSEWHERE",
    "HF_REFUSED",
    "INVALID_SERVICE_URL",
    "REQUEST_REFUSED",
    "SETTINGS_REFUSED",
    // Download failures the user can act on.
    "DOWNLOAD_NO_SIZE",
    "DOWNLOAD_NAME_CLASH",
    "DOWNLOAD_NOT_PERMITTED",
  ];
  for (const code of userFacing) assert.ok(CODE_KEYS.has(code), `${code} has a key in CODE_KEYS`);
  for (const [code, { key, params }] of CODE_KEYS) {
    for (const [tag, catalog] of Object.entries(all)) {
      assert.ok(core.validEntry(catalog[key]), `${tag} is missing ${key} (${code})`);
      assert.deepEqual(placeholders(catalog[key]), [...params].sort(), `${tag}:${key} takes ${params}`);
    }
    if (params.length || SHOWN_AS_THROWN.has(code)) continue;
    // The code's own text, never the English message it was thrown with.
    const text = describeError(Object.assign(new Error("raw English at /home/someone"), { code }));
    assert.equal(text, catalogs.en[key], code);
  }
  for (const key of KEYS) {
    for (const [tag, catalog] of Object.entries(all)) {
      assert.ok(core.validEntry(catalog[key]), `${tag} is missing ${key}`);
      assert.deepEqual(placeholders(catalog[key]), placeholders(catalogs.en[key]), `${tag}:${key}`);
    }
  }
  // Shown as thrown only where the throw site words it with t() already.
  assert.deepEqual([...SHOWN_AS_THROWN], ["SETTINGS_REFUSED"]);
  const worded = Object.assign(new Error("Already in the list."), { code: "SETTINGS_REFUSED" });
  assert.equal(describeError(worded), "Already in the list.");
  // A keyed refusal is worded from its key, in the language it is shown in.
  const keyed = Object.assign(new Error("English"), {
    code: "HF_REFUSED",
    i18n: { key: "error.hfNotRepo", params: { input: "x y" } },
  });
  assert.equal(describeError(keyed), core.createTranslator({ locale: "en" }).t("error.hfNotRepo", { input: "x y" }));
});

test("a refusal naming long file paths or a long address is shown whole, as thrown", () => {
  const { describeError, userError } = require("../main/error-text");
  const files =
    "sherpa-onnx-whisper-large-v3/onnx/encoder_model.onnx, " +
    "sherpa-onnx-whisper-large-v3/onnx/decoder_model.onnx, " +
    "sherpa-onnx-whisper-large-v3/onnx/decoder_model_merged.onnx, …";
  for (const err of [
    userError("HF_REFUSED", "error.hfUnknownFamily", { files }),
    userError("HF_REFUSED", "error.hfNoRoleOnnx", { count: 5, files }),
    userError("INVALID_SERVICE_URL", "error.baseUrlInvalid", { url: `http://${"a".repeat(120)}.example:99999/v1` }),
  ]) {
    assert.ok(err.message.length > 160, err.i18n.key);
    assert.equal(describeError(err), err.message, err.i18n.key);
  }
  // Still bounded: a parameter never brings a whole body along.
  const huge = userError("HF_REFUSED", "error.hfNotRepo", { input: "x".repeat(5000) });
  assert.ok(describeError(huge).length < 600);
});

test("main's refusals carry their key, and keep their English wording for the log", async () => {
  const { parseRepoInput } = require("../main/services/hf-models");
  const { serviceUrl } = require("../main/services/service-url");
  const en = core.createTranslator({ locale: "en" });
  const keyOf = (fn) => {
    try {
      fn();
    } catch (err) {
      return { code: err.code, key: err.i18n?.key, message: err.message };
    }
    return null;
  };
  assert.deepEqual(
    keyOf(() => parseRepoInput("")),
    {
      code: "HF_REFUSED",
      key: "error.hfPasteRepo",
      message: "Paste a Hugging Face URL or owner/model",
    }
  );
  assert.deepEqual(
    keyOf(() => parseRepoInput("ftp://huggingface.co/a/b")),
    {
      code: "HF_REFUSED",
      key: "error.hfHttpsOnly",
      message: "URL must start with https://",
    }
  );
  assert.deepEqual(
    keyOf(() => serviceUrl("", "/models")),
    {
      code: "INVALID_SERVICE_URL",
      key: "error.baseUrlRequired",
      message: en.t("error.baseUrlRequired"),
    }
  );
  assert.equal(en.t("error.baseUrlRequired"), "Base URL is required");
});

test("every settings save error code has its text in every catalog, the draft included, without placeholders", () => {
  const { describeError } = require("../main/error-text");
  const keys = {
    SETTINGS_NOT_READY: "error.settingsNotReady",
    SETTINGS_FILE_BLOCKED: "error.settingsFileBlocked",
    SETTINGS_WRITE_FAILED: "error.settingsWriteFailed",
  };
  for (const [code, key] of Object.entries(keys)) {
    for (const [tag, catalog] of Object.entries({ ...catalogs, ro: draftRo })) {
      assert.ok(typeof catalog[key] === "string" && catalog[key], `${tag} is missing ${key}`);
      assert.doesNotMatch(catalog[key], /\{\w+\}/, `${tag}:${key} takes no parameters`);
    }
    const raw = `${code}: open '/home/someone/.config/Earheart/settings.json'`;
    const text = describeError(Object.assign(new Error(raw), { code }));
    assert.equal(text, catalogs.en[key], code);
    assert.ok(!text.includes("settings.json"), code);
  }
});
