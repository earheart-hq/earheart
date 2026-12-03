// Text snippets (#334): "when you say X, type this saved block". Records,
// validation, merging and the placeholder tags. Shared by main (settings load,
// IPC, the pipeline) and the Settings window and wizard, like aliases.js is
// (classic-script globals there, so everything sits in one IIFE).
//
// Stored as a top-level `snippets` setting (it must work with cleanup off):
//   [{ id: "snp_k3j2h1", triggers: ["my address"], content: "1 Main St\nTown" }]
//
// - `id` is stable: edits keep it, so concurrent windows merge per snippet.
// - A trigger is a short spoken phrase; two snippets can never share one
//   (compared the way aliases compare heard forms: NFC, case-folded, runs of
//   whitespace collapsed).
// - `content` is inserted byte for byte (line endings are stored as "\n"),
//   except for the four tags below.
//
// Tags, written {{name}}: clipboard, date, time, timezone. A tag with another
// name, or none, is not an error at expansion time: it stays as typed. Saving
// from Settings refuses one, so a typo is caught where it is made. Rendering is
// a single pass: what a tag inserts (the clipboard above all) is never scanned
// for tags again.

/** @typedef {{ id: string, triggers: string[], content: string }} SnippetRecord */
/**
 * What renderSnippet's tags read: the clipboard text, the clock, an IANA zone.
 * @typedef {{ clipboard?: string, now?: Date, timeZone?: string }} SnippetContext
 */
/**
 * One stored entry made valid, or why it can't be.
 * @typedef {{ record: SnippetRecord, problem?: undefined, trigger?: undefined }
 *   | { record?: undefined, problem: string, trigger?: boolean }} CleanedSnippet
 */

const SnippetsLib = (() => {
  const aliasKeyOf = typeof require === "function" ? require("./aliases").aliasKey : aliasKey;

  const SNIPPET_MAX = 100;
  const SNIPPET_TRIGGERS_MAX = 8;
  const SNIPPET_TRIGGER_MAX = 120;
  const SNIPPET_CONTENT_MAX = 8000;
  const CLIPBOARD_MAX = 20000;
  const SNIPPET_TAGS = ["clipboard", "date", "time", "timezone"];

  const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
  const TAG_PATTERN = /\{\{([^{}]*)\}\}/g;

  function newSnippetId() {
    const bytes = new Uint8Array(8);
    globalThis.crypto.getRandomValues(bytes);
    return `snp_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
  }

  // The window's i18n client, or main's controller where main loads this
  // file. Numbers go in as strings so they read exactly as before.
  const snippetsI18n = () => (typeof i18n !== "undefined" ? i18n : require("../main/i18n"));
  // The tag names, never translated; passed as values so their braces aren't
  // read as placeholders.
  const TAG_NAMES = { clipboard: "{{clipboard}}", date: "{{date}}", time: "{{time}}", timezone: "{{timezone}}" };

  /** @param {unknown} text */
  const cleanTrigger = (text) => String(text).normalize("NFC").trim().replace(/\s+/gu, " ");

  // Why `text` can't be a trigger, or "" when it can.
  /**
   * @param {unknown} text
   * @returns {string}
   */
  function triggerProblem(text) {
    const { t } = snippetsI18n();
    if (typeof text !== "string" || !text.trim()) return t("snippets.enterTrigger");
    if (/[\x00-\x1f\x7f]/.test(text.trim())) return t("snippets.triggerOneLine");
    const phrase = cleanTrigger(text);
    if (phrase.length > SNIPPET_TRIGGER_MAX) return t("snippets.triggerTooLong", { max: String(SNIPPET_TRIGGER_MAX) });
    if (!/[\p{L}\p{N}]/u.test(phrase)) return t("snippets.triggerNoLetter");
    return "";
  }

  // `{{...}}` spans whose name is not one of the tags, as typed.
  /** @param {unknown} content */
  function unknownTags(content) {
    /** @type {string[]} */
    const bad = [];
    for (const m of String(content).matchAll(TAG_PATTERN)) {
      if (!SNIPPET_TAGS.includes(m[1].trim().toLowerCase())) bad.push(m[0]);
    }
    return bad;
  }

  // Why `content` can't be a snippet body, or "". Unknown tags only count
  // when `strictTags`: stored files are read leniently.
  /**
   * @param {unknown} content
   * @param {boolean} [strictTags]
   * @returns {string}
   */
  function contentProblem(content, strictTags) {
    const { t } = snippetsI18n();
    if (typeof content !== "string" || !content.trim()) return t("snippets.enterContent");
    if (content.length > SNIPPET_CONTENT_MAX) return t("snippets.contentTooLong", { max: String(SNIPPET_CONTENT_MAX) });
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(content)) return t("snippets.controlChars");
    if (strictTags) {
      const bad = unknownTags(content);
      if (bad.length) {
        return bad[0].slice(2, -2).trim() === ""
          ? t("snippets.emptyTag", { tag: "{{}}", ...TAG_NAMES })
          : t("snippets.unknownTag", { tag: bad[0], ...TAG_NAMES });
      }
    }
    return "";
  }

  /** @param {string} content */
  const normalizeContent = (content) => content.replace(/\r\n?/g, "\n");

  // One record made valid, or the reason it can't be. Triggers are cleaned and
  // deduplicated within the record; the cross-record rules are the callers'.
  /**
   * @param {any} entry a stored or submitted entry, not validated yet
   * @param {boolean} strictTags
   * @returns {CleanedSnippet}
   */
  function cleanRecord(entry, strictTags) {
    const { t } = snippetsI18n();
    if (!entry || typeof entry !== "object") return { problem: t("snippets.notObject") };
    if (typeof entry.id !== "string" || !ID_PATTERN.test(entry.id)) return { problem: t("snippets.noId") };
    const content = typeof entry.content === "string" ? normalizeContent(entry.content) : entry.content;
    const problem = contentProblem(content, strictTags);
    if (problem) return { problem };
    /** @type {string[]} */
    const triggers = [];
    const seen = new Set();
    for (const raw of Array.isArray(entry.triggers) ? entry.triggers : []) {
      const bad = triggerProblem(raw);
      if (bad) return { problem: bad, trigger: true };
      const key = aliasKeyOf(raw);
      if (seen.has(key)) continue;
      seen.add(key);
      triggers.push(cleanTrigger(raw));
    }
    if (triggers.length === 0) return { problem: t("snippets.noTrigger"), trigger: true };
    if (triggers.length > SNIPPET_TRIGGERS_MAX) {
      return { problem: t("snippets.tooManyTriggers", { max: String(SNIPPET_TRIGGERS_MAX) }), trigger: true };
    }
    return { record: { id: entry.id, triggers, content } };
  }

  // The records as stored, made valid without ever throwing: settings.json may
  // be hand-edited or written by another version. Invalid snippets are
  // dropped; a trigger claimed twice stays with the first snippet that has it.
  // Idempotent. `onDrop(reason)` reports each dropped entry.
  /**
   * @param {unknown} value
   * @param {(reason: string) => void} [onDrop]
   * @returns {SnippetRecord[]}
   */
  function normalizeSnippets(value, onDrop = () => {}) {
    /** @type {SnippetRecord[]} */
    const records = [];
    const ids = new Set();
    const owned = new Set();
    for (const entry of Array.isArray(value) ? value : []) {
      const { record, problem } = cleanRecord(entry, false);
      if (!record) {
        onDrop(problem);
        continue;
      }
      if (ids.has(record.id)) {
        onDrop(`a second snippet with id ${record.id}`);
        continue;
      }
      if (records.length >= SNIPPET_MAX) {
        onDrop("a snippet past the limit");
        continue;
      }
      const triggers = record.triggers.filter((t) => !owned.has(aliasKeyOf(t)));
      if (triggers.length !== record.triggers.length)
        onDrop(`a trigger already owned by another snippet (${record.id})`);
      if (triggers.length === 0) continue;
      for (const t of triggers) owned.add(aliasKeyOf(t));
      ids.add(record.id);
      records.push({ ...record, triggers });
    }
    return records;
  }

  // Strict, throwing validation of what a user is saving. Returns the
  // normalized records. `trusted` is the snippets already on disk: one of them
  // that has not changed is accepted even if it holds a tag a newer version
  // would refuse, so an old file can never block saving something else.
  // Every throw is a translated refusal, coded so main's IPC shows it as is
  // (main/error-text.js SHOWN_AS_THROWN).
  /** @param {string} message */
  const refused = (message) => Object.assign(new Error(message), { code: "SETTINGS_REFUSED" });
  /**
   * @param {unknown} value
   * @param {{ trusted?: SnippetRecord[] }} [options]
   * @returns {SnippetRecord[]}
   */
  function validateSnippets(value, { trusted = [] } = {}) {
    const { t } = snippetsI18n();
    if (!Array.isArray(value)) throw refused(t("snippets.listInvalid"));
    if (value.length > SNIPPET_MAX) throw refused(t("snippets.tooMany", { max: String(SNIPPET_MAX) }));
    const same = new Map(trusted.map((r) => [r?.id, JSON.stringify(r)]));
    /** @type {SnippetRecord[]} */
    const out = [];
    const ids = new Set();
    /** @type {Map<string, string>} */
    const owners = new Map();
    value.forEach((entry, index) => {
      const unchanged = same.get(entry?.id) === JSON.stringify(entry);
      const { record, problem } = cleanRecord(entry, !unchanged);
      const at = String(index + 1);
      if (!record) throw refused(t("snippets.problem", { index: at, problem }));
      const named = { index: at, trigger: record.triggers[0] };
      if (ids.has(record.id)) throw refused(t("snippets.duplicateId", named));
      ids.add(record.id);
      for (const trigger of record.triggers) {
        const key = aliasKeyOf(trigger);
        if (owners.has(key)) {
          throw refused(t("snippets.triggerTaken", { ...named, taken: trigger, owner: owners.get(key) }));
        }
        owners.set(key, record.triggers[0]);
      }
      out.push(record);
    });
    return out;
  }

  // Merge a form's edits into what main has saved since, by intent and per
  // snippet id (like mergeAliases): a snippet the form deleted goes, one it
  // added or edited comes in whole, and snippets another window added or
  // edited while the form was open stay. Throws (so the save fails and the
  // live list is untouched) when the union breaks a rule, e.g. two windows
  // each gave a different snippet the same trigger.
  /**
   * @param {unknown} baseline
   * @param {unknown} edited
   * @param {unknown} live
   */
  function mergeSnippets(baseline, edited, live) {
    /** @param {unknown} list */
    const key = (list) => new Map(normalizeSnippets(list).map((r) => [r.id, r]));
    const before = key(baseline);
    const wanted = key(edited);
    const current = key(live);
    /** @type {Map<string, SnippetRecord>} */
    const result = new Map();
    for (const [id, record] of wanted) {
      const touched = JSON.stringify(before.get(id)) !== JSON.stringify(record);
      if (touched) result.set(id, record);
      else if (current.has(id)) result.set(id, /** @type {SnippetRecord} */ (current.get(id)));
      // untouched here and gone from live: deleted elsewhere, stays deleted
    }
    for (const [id, record] of current) {
      if (result.has(id)) continue;
      // The form deleted it, unless it was changed elsewhere in the meantime
      // (then the newer edit is kept); one the form never saw stays.
      if (!wanted.has(id) && before.has(id) && JSON.stringify(before.get(id)) === JSON.stringify(record)) continue;
      result.set(id, record);
    }
    return validateSnippets([...result.values()], { trusted: [...current.values()] });
  }

  // The trigger identity, exposed for the matcher and the Settings search.
  const triggerKey = aliasKeyOf;

  // ---- tags ----

  // Calendar parts of `now` in `timeZone` (an IANA name). A name the runtime
  // doesn't know falls back to the system zone, never throws.
  /**
   * @param {Date} now
   * @param {string | undefined} timeZone
   */
  function zoneParts(now, timeZone) {
    /** @param {string | undefined} zone */
    const build = (zone) => {
      const f = new Intl.DateTimeFormat("en-CA", {
        ...(zone ? { timeZone: zone } : {}),
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      });
      const parts = Object.fromEntries(f.formatToParts(now).map((p) => [p.type, p.value]));
      return { parts, zone: zone || f.resolvedOptions().timeZone };
    };
    let built;
    try {
      built = build(timeZone);
    } catch {
      built = build(undefined);
    }
    const { parts, zone } = built;
    return {
      date: `${parts.year}-${parts.month}-${parts.day}`,
      time: `${parts.hour === "24" ? "00" : parts.hour}:${parts.minute}`,
      timezone: zone,
    };
  }

  // Replace the tags in `content`. `context`: { clipboard, now, timeZone }.
  // One pass over the original text, so inserted text is never re-read.
  /**
   * @param {string} content
   * @param {SnippetContext} [context]
   * @returns {string}
   */
  function renderSnippet(content, context = {}) {
    if (typeof content !== "string" || !content.includes("{{")) return content;
    // The clock is read once, on the first time tag, so they all agree.
    /** @type {ReturnType<typeof zoneParts> | null} */
    let when = null;
    const parts = () => {
      when ??= zoneParts(context.now ?? new Date(), context.timeZone);
      return when;
    };
    const values = {
      clipboard: () => String(context.clipboard ?? "").slice(0, CLIPBOARD_MAX),
      date: () => parts().date,
      time: () => parts().time,
      timezone: () => parts().timezone,
    };
    return content.replace(TAG_PATTERN, (whole, name) => {
      const tag = name.trim().toLowerCase();
      return SNIPPET_TAGS.includes(tag) ? values[/** @type {keyof typeof values} */ (tag)]() : whole;
    });
  }

  /** @param {unknown} records */
  const usesClipboard = (records) =>
    (Array.isArray(records) ? records : []).some(
      (r) =>
        typeof r?.content === "string" &&
        [...r.content.matchAll(TAG_PATTERN)].some((m) => m[1].trim().toLowerCase() === "clipboard")
    );

  return {
    SNIPPET_MAX,
    SNIPPET_TRIGGERS_MAX,
    SNIPPET_TRIGGER_MAX,
    SNIPPET_CONTENT_MAX,
    CLIPBOARD_MAX,
    SNIPPET_TAGS,
    newSnippetId,
    cleanTrigger,
    triggerProblem,
    contentProblem,
    unknownTags,
    normalizeSnippets,
    validateSnippets,
    mergeSnippets,
    triggerKey,
    renderSnippet,
    usesClipboard,
  };
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = SnippetsLib;
}
