// Settings: destination-aware formatting rules and spoken snippets.

/* ---------- formatting by destination (#336) ---------- */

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
  select.value = formattingStyles.some((s) => s.id === value) ? value : "standard";
  return select;
}

function addFormatRow(rule) {
  const row = document.createElement("div");
  row.className = "row format-rule";
  row.setAttribute("role", "listitem");
  row.dataset.ruleId = rule.id || "";

  const type = document.createElement("select");
  type.setAttribute("aria-label", "Rule applies to");
  for (const [value, text] of [["host", "Website"], ["app", "Application"]]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = text;
    type.append(option);
  }
  type.value = rule.scope?.type === "app" ? "app" : "host";

  const value = document.createElement("input");
  value.type = "text";
  value.spellcheck = false;
  value.autocomplete = "off";
  value.maxLength = 253;
  value.setAttribute("aria-label", "Website or application id");
  value.placeholder = "github.com";
  value.value = rule.scope?.value || "";

  const style = formatStyleSelect(rule.style, "Formatting style");

  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "ghost";
  remove.textContent = "Remove";
  remove.setAttribute("aria-label", "Remove rule");
  remove.addEventListener("click", () => {
    row.remove();
    $("format-add").focus();
  });
  row.append(type, value, style, remove);
  $("format-rules").append(row);
}

function renderFormatting(formatting) {
  const select = $("format-default");
  select.replaceChildren(...formatStyleSelect(formatting?.defaultStyle, "").children);
  select.value = formattingStyles.some((s) => s.id === formatting?.defaultStyle) ? formatting.defaultStyle : "standard";
  $("format-rules").replaceChildren();
  (formatting?.rules || []).forEach((rule) => addFormatRow(rule));
}

// Rows → stored shape. Empty rows are skipped; main validates the rest
// (exact host / app id, no duplicates) when it saves.
function collectFormatting() {
  const rules = [...document.querySelectorAll("#format-rules .format-rule")]
    .map((row) => {
      const [type, value, style] = row.querySelectorAll("select, input");
      return { id: row.dataset.ruleId, scope: { type: type.value, value: value.value.trim() }, style: style.value };
    })
    .filter((rule) => rule.scope.value);
  return { defaultStyle: $("format-default").value || "standard", rules };
}

$("format-add").addEventListener("click", () => {
  addFormatRow({ id: `rule-${Date.now().toString(36)}`, scope: { type: "host", value: "" }, style: "standard" });
  document.querySelector("#format-rules .format-rule:last-child input").focus();
});

/* ---------- snippets (#334) ---------- */

// The list lives in current.snippets and is saved with everything else;
// "Add/Update snippet" validates one edit at once (the same rules main applies
// on Save) so a mistake is named where it is made. The editor holds a draft
// until then, and Save refuses while a draft is unapplied.
let snippetQuery = "";
let snippetEditing = null; // null = closed, else { id: string|null } (null = a new snippet)

const snippetsList = () => (Array.isArray(current?.snippets) ? current.snippets : []);

function snippetDraft() {
  return {
    triggers: $("snippet-triggers").value.split("\n").map((t) => t.trim()).filter(Boolean),
    content: $("snippet-content").value,
  };
}

// Whether the open editor holds anything not yet applied to the list.
function snippetEditorDirty() {
  if (!snippetEditing) return false;
  const draft = snippetDraft();
  const saved = snippetsList().find((r) => r.id === snippetEditing.id);
  if (!saved) return draft.triggers.length > 0 || draft.content !== "";
  return JSON.stringify(draft.triggers) !== JSON.stringify(saved.triggers) || draft.content !== saved.content;
}

function snippetMatches(record, query) {
  const needle = query.normalize("NFC").trim().toLowerCase();
  if (!needle) return true;
  return [...record.triggers, record.content].some((t) => t.normalize("NFC").toLowerCase().includes(needle));
}

function renderSnippets() {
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
    edit.textContent = "Edit";
    edit.setAttribute("aria-label", `Edit snippet ${record.triggers[0]}`);
    edit.addEventListener("click", () => openSnippetEditor(record));
    li.append(body, edit);
    list.appendChild(li);
  }
  $("snippet-empty").textContent = all.length === 0
    ? "No snippets yet. Add one to dictate a longer text by saying a short phrase."
    : shown.length === 0 ? `No snippets match “${snippetQuery.trim()}”.` : "";
  $("snippet-count").textContent = `${all.length} of ${SnippetsLib.SNIPPET_MAX} snippets`;
  $("snippet-new").disabled = all.length >= SnippetsLib.SNIPPET_MAX;
}

function renderSnippetPreview() {
  const { content } = snippetDraft();
  // The clipboard is only known when you dictate; the preview shows where it goes.
  $("snippet-preview").textContent = SnippetsLib.renderSnippet(content, { clipboard: "‹clipboard›", now: new Date() });
}

function showSnippetError(message) {
  const el = $("snippet-error");
  el.textContent = message;
  el.hidden = !message;
}

function openSnippetEditor(record) {
  snippetEditing = { id: record ? record.id : null };
  $("snippet-triggers").value = record ? record.triggers.join("\n") : "";
  $("snippet-content").value = record ? record.content : "";
  $("snippet-editor-title").textContent = record ? "Edit snippet" : "New snippet";
  $("snippet-apply").textContent = record ? "Update snippet" : "Add snippet";
  $("snippet-delete").hidden = !record;
  $("snippet-editor").hidden = false;
  showSnippetError("");
  renderSnippetPreview();
  renderSnippets();
  $("snippet-triggers").focus();
}

function closeSnippetEditor() {
  snippetEditing = null;
  $("snippet-editor").hidden = true;
  showSnippetError("");
  renderSnippets();
}

// The list is replaced wholesale by a save in flight (current = the saved
// settings), so changes wait for it.
const snippetsLocked = () => saveButton.disabled;

$("snippet-new").addEventListener("click", () => { if (!snippetsLocked()) openSnippetEditor(null); });
$("snippet-cancel").addEventListener("click", closeSnippetEditor);
$("snippet-search").addEventListener("input", (event) => {
  snippetQuery = event.target.value;
  renderSnippets();
});
for (const id of ["snippet-triggers", "snippet-content"]) $(id).addEventListener("input", renderSnippetPreview);
for (const button of document.querySelectorAll("[data-snippet-tag]")) {
  button.addEventListener("click", () => {
    const field = $("snippet-content");
    field.setRangeText(`{{${button.dataset.snippetTag}}}`, field.selectionStart, field.selectionEnd, "end");
    field.focus();
    renderSnippetPreview();
  });
}

$("snippet-apply").addEventListener("click", () => {
  if (!snippetEditing || snippetsLocked()) return;
  const list = snippetsList();
  const draft = snippetDraft();
  const existing = list.find((r) => r.id === snippetEditing.id);
  const record = { id: existing ? existing.id : SnippetsLib.newSnippetId(), ...draft };
  const next = existing ? list.map((r) => (r.id === existing.id ? record : r)) : [...list, record];
  try {
    current.snippets = SnippetsLib.validateSnippets(next, { trusted: baseline?.snippets });
  } catch (err) {
    showSnippetError(err.message);
    return;
  }
  closeSnippetEditor();
});

$("snippet-delete").addEventListener("click", () => {
  if (!snippetEditing?.id || snippetsLocked()) return;
  current.snippets = snippetsList().filter((r) => r.id !== snippetEditing.id);
  closeSnippetEditor();
});

