// Settings: destination-aware formatting rules and spoken snippets.

import { $ } from "../forms/dom.js";
import { baseline, current, formattingStyles } from "./state.js";
import { formChanged, renderSaveLine, whenSaved } from "../settings.js";

/** One saved formatting rule (settings.formatting.rules[]); a saved one may lack fields.
 * @typedef {{ id?: string, scope?: { type?: string, value?: string }, style?: string }} FormatRule */
/** settings.formatting.
 * @typedef {{ defaultStyle?: string, rules?: FormatRule[] }} FormattingSettings */
/** One spoken snippet (settings.snippets[]).
 * @typedef {{ id: string, triggers: string[], content: string }} Snippet */

/* ---------- formatting by destination (#336) ---------- */

/**
 * @param {string | undefined} value
 * @param {string} label
 */
function formatStyleSelect(value, label) {
  const select = document.createElement("select");
  select.setAttribute("aria-label", label);
  for (const style of formattingStyles) {
    const option = document.createElement("option");
    option.value = style.id;
    option.textContent = style.label;
    option.title = style.hint;
    select.append(option);
  }
  // A style id matched it, so `value` is a string there.
  select.value = formattingStyles.some((s) => s.id === value) ? /** @type {string} */ (value) : "standard";
  return select;
}

/** @param {FormatRule} rule */
function addFormatRow(rule) {
  const row = document.createElement("div");
  row.className = "row format-rule";
  row.setAttribute("role", "listitem");
  row.dataset.ruleId = rule.id || "";

  const type = document.createElement("select");
  for (const value of ["host", "app"]) {
    const option = document.createElement("option");
    option.value = value;
    type.append(option);
  }
  type.value = rule.scope?.type === "app" ? "app" : "host";

  const value = document.createElement("input");
  value.type = "text";
  value.spellcheck = false;
  value.autocomplete = "off";
  value.maxLength = 253;
  value.placeholder = "github.com";
  value.value = rule.scope?.value || "";

  const style = formatStyleSelect(rule.style, "");

  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "ghost";
  remove.addEventListener("click", () => {
    row.remove();
    $("format-add").focus();
  });
  row.append(type, value, style, remove);
  labelFormatRow(row);
  $("format-rules").append(row);
}

// A rule row's words, set in place (its controls are tracked for unsaved
// edits, so a language change must not rebuild them).
/** @param {Element} row a .format-rule row, as addFormatRow builds it */
function labelFormatRow(row) {
  // Its four controls, in the order addFormatRow appends them.
  const [type, value, style, remove] =
    /** @type {[HTMLSelectElement, HTMLInputElement, HTMLSelectElement, HTMLButtonElement]} */ (
      /** @type {unknown} */ (row.children)
    );
  type.setAttribute("aria-label", i18n.t("rt.ruleAppliesTo"));
  type.options[0].textContent = i18n.t("rt.ruleWebsite");
  type.options[1].textContent = i18n.t("rt.ruleApplication");
  value.setAttribute("aria-label", i18n.t("rt.ruleTarget"));
  style.setAttribute("aria-label", i18n.t("rt.formattingStyle"));
  remove.textContent = i18n.t("rt.remove");
  remove.setAttribute("aria-label", i18n.t("rt.removeRule"));
}
i18n.onChange(() => {
  for (const row of document.querySelectorAll("#format-rules .format-rule")) labelFormatRow(row);
});

/** @param {FormattingSettings | undefined} formatting */
export function renderFormatting(formatting) {
  const select = $("format-default");
  select.replaceChildren(...formatStyleSelect(formatting?.defaultStyle, "").children);
  // A style id matched it, so `formatting.defaultStyle` is there.
  select.value = formattingStyles.some((s) => s.id === formatting?.defaultStyle)
    ? /** @type {string} */ (/** @type {FormattingSettings} */ (formatting).defaultStyle)
    : "standard";
  $("format-rules").replaceChildren();
  (formatting?.rules || []).forEach((rule) => {
    addFormatRow(rule);
  });
}

// Rows → stored shape. Empty rows are skipped; main validates the rest
// (exact host / app id, no duplicates) when it saves.
export function collectFormatting() {
  const rules = [.../** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll("#format-rules .format-rule"))]
    .map((row) => {
      const [type, value, style] = /** @type {NodeListOf<HTMLInputElement | HTMLSelectElement>} */ (
        row.querySelectorAll("select, input")
      );
      return { id: row.dataset.ruleId, scope: { type: type.value, value: value.value.trim() }, style: style.value };
    })
    .filter((rule) => rule.scope.value);
  return { defaultStyle: $("format-default").value || "standard", rules };
}

$("format-add").addEventListener("click", () => {
  addFormatRow({ id: `rule-${Date.now().toString(36)}`, scope: { type: "host", value: "" }, style: "standard" });
  /** @type {HTMLInputElement} */ (document.querySelector("#format-rules .format-rule:last-child input")).focus();
});

/* ---------- snippets (#334) ---------- */

// The list lives in current.snippets and is saved with everything else;
// "Add/Update snippet" validates one edit at once (the same rules main applies
// on Save) so a mistake is named where it is made. The editor holds a draft
// until then; the header says so while it does. If Settings closes (or is
// flushed for a quit, an update install or the wizard) with a draft open, a
// complete one is saved with the rest and an incomplete one is dropped and
// logged (foldSnippetDraft).
let snippetQuery = "";
// null = closed, else { id, newId }: the snippet edited (null = a new one),
// and the id a new one gets when it is added.
/** @type {{ id: string | null, newId: string } | null} */
let snippetEditing = null;

/** @type {() => Snippet[]} */
export const snippetsList = () => (Array.isArray(current?.snippets) ? current.snippets : []);

function snippetDraft() {
  return {
    triggers: $("snippet-triggers")
      .value.split("\n")
      .map((t) => t.trim())
      .filter(Boolean),
    content: $("snippet-content").value,
  };
}

// Whether the open editor holds anything not yet applied to the list.
export function snippetEditorDirty() {
  if (!snippetEditing) return false;
  const draft = snippetDraft();
  // Checked just above; find() runs before anything can close the editor.
  const saved = snippetsList().find((r) => r.id === /** @type {{ id: string | null }} */ (snippetEditing).id);
  if (!saved) return draft.triggers.length > 0 || draft.content !== "";
  return JSON.stringify(draft.triggers) !== JSON.stringify(saved.triggers) || draft.content !== saved.content;
}

/**
 * @param {Snippet} record
 * @param {string} query
 */
function snippetMatches(record, query) {
  const needle = query.normalize("NFC").trim().toLowerCase();
  if (!needle) return true;
  return [...record.triggers, record.content].some((t) => t.normalize("NFC").toLowerCase().includes(needle));
}

export function renderSnippets() {
  const all = snippetsList();
  const shown = all.filter((r) => snippetMatches(r, snippetQuery));
  const list = $("snippet-list");
  list.replaceChildren();
  for (const record of shown) {
    const li = document.createElement("li");
    li.dataset.id = record.id;
    if (snippetEditing?.id === record.id) li.classList.add("editing");
    const body = document.createElement("div");
    body.className = "snippet-body";
    const triggers = document.createElement("div");
    triggers.className = "snippet-triggers";
    triggers.textContent = record.triggers.join(" · ");
    const excerpt = document.createElement("div");
    excerpt.className = "snippet-excerpt";
    excerpt.textContent = record.content.replace(/\s*\n\s*/g, " ⏎ ");
    body.append(triggers, excerpt);
    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "ghost";
    edit.textContent = i18n.t("rt.edit");
    edit.setAttribute("aria-label", i18n.t("rt.editSnippetNamed", { trigger: record.triggers[0] }));
    edit.addEventListener("click", () => openSnippetEditor(record));
    li.append(body, edit);
    list.appendChild(li);
  }
  $("snippet-empty").textContent =
    all.length === 0
      ? i18n.t("rt.snippetsEmpty")
      : shown.length === 0
        ? i18n.t("rt.snippetsNoMatch", { query: snippetQuery.trim() })
        : "";
  $("snippet-count").textContent = i18n.t("rt.snippetCount", { used: all.length, count: SnippetsLib.SNIPPET_MAX });
  $("snippet-new").disabled = all.length >= SnippetsLib.SNIPPET_MAX;
}

function renderSnippetPreview() {
  const { content } = snippetDraft();
  // The clipboard is only known when you dictate; the preview shows where it goes.
  $("snippet-preview").textContent = SnippetsLib.renderSnippet(content, {
    clipboard: i18n.t("rt.snippetClipboardPlaceholder"),
    now: new Date(),
  });
}

/** @param {string} message */
function showSnippetError(message) {
  const el = $("snippet-error");
  el.textContent = message;
  el.hidden = !message;
}

/** @param {Snippet | null} record null: a new snippet */
function openSnippetEditor(record) {
  snippetEditing = { id: record ? record.id : null, newId: SnippetsLib.newSnippetId() };
  $("snippet-triggers").value = record ? record.triggers.join("\n") : "";
  $("snippet-content").value = record ? record.content : "";
  labelSnippetEditor();
  $("snippet-delete").hidden = !record;
  $("snippet-editor").hidden = false;
  showSnippetError("");
  renderSnippetPreview();
  renderSnippets();
  renderSaveLine();
  $("snippet-triggers").focus();
}

// The editor's heading and button: new or an existing snippet.
function labelSnippetEditor() {
  const existing = snippetEditing?.id != null;
  $("snippet-editor-title").textContent = existing ? i18n.t("rt.editSnippet") : i18n.t("rt.newSnippet");
  $("snippet-apply").textContent = existing ? i18n.t("rt.updateSnippet") : i18n.t("rt.addSnippet");
}
i18n.onChange(() => {
  if (!current) return;
  renderSnippets();
  if (snippetEditing) {
    labelSnippetEditor();
    renderSnippetPreview();
  }
});

function closeSnippetEditor() {
  snippetEditing = null;
  $("snippet-editor").hidden = true;
  showSnippetError("");
  renderSnippets();
  renderSaveLine();
}

// The list with the open draft applied, validated as Add/Update does: throws
// the refusal when the draft can't be saved. Only called with the editor open.
function listWithDraft() {
  const list = snippetsList();
  const draft = snippetDraft();
  const existing = list.find((r) => r.id === /** @type {{ id: string | null }} */ (snippetEditing).id);
  const record = { id: existing ? existing.id : /** @type {{ newId: string }} */ (snippetEditing).newId, ...draft };
  const next = existing ? list.map((r) => (r.id === existing.id ? record : r)) : [...list, record];
  return SnippetsLib.validateSnippets(next, { trusted: baseline?.snippets });
}

// Settings is going away with the snippet editor open: a complete draft
// (every required field filled, and valid) joins the list, to be saved with
// the rest; anything else is dropped, and main logs that it was (never what
// it held). Either way the editor closes. Returns whether the list changed.
// Called with no save in flight, or as the window unloads (whose save is the
// last thing it sends).
export function foldSnippetDraft() {
  if (!snippetEditorDirty()) return false;
  let next = null;
  try {
    next = listWithDraft();
  } catch {
    // Incomplete or refused: there is nothing to save.
  }
  if (next) current.snippets = next;
  else earheart.send("settings:draft-dropped");
  closeSnippetEditor();
  return Boolean(next);
}

// The list is replaced wholesale by a save in flight (current = the saved
// settings), so changes wait for it to land (whenSaved, settings.js).
$("snippet-new").addEventListener("click", () => whenSaved(() => openSnippetEditor(null)));
$("snippet-cancel").addEventListener("click", closeSnippetEditor);
$("snippet-search").addEventListener("input", (event) => {
  snippetQuery = /** @type {HTMLInputElement} */ (event.target).value;
  renderSnippets();
});
for (const id of ["snippet-triggers", "snippet-content"]) {
  $(id).addEventListener("input", renderSnippetPreview);
  $(id).addEventListener("input", renderSaveLine);
}
for (const button of /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll("[data-snippet-tag]"))) {
  button.addEventListener("click", () => {
    const field = $("snippet-content");
    field.setRangeText(`{{${button.dataset.snippetTag}}}`, field.selectionStart, field.selectionEnd, "end");
    field.focus();
    renderSnippetPreview();
  });
}

$("snippet-apply").addEventListener("click", () =>
  whenSaved(() => {
    if (!snippetEditing) return;
    try {
      current.snippets = listWithDraft();
    } catch (err) {
      showSnippetError(/** @type {Error} */ (err).message);
      return;
    }
    closeSnippetEditor();
    formChanged();
  })
);

$("snippet-delete").addEventListener("click", () =>
  whenSaved(() => {
    if (!snippetEditing?.id) return;
    // Checked just above; the filter runs before anything can close the editor.
    current.snippets = snippetsList().filter((r) => r.id !== /** @type {{ id: string }} */ (snippetEditing).id);
    closeSnippetEditor();
    formChanged();
  })
);
