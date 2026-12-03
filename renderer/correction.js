// The cast: the tag behind an id is in the markup, which tsc cannot see;
// renderer/types/page-ids.d.ts records it (test/renderer-types.test.js).
/** @type {ById<CorrectionPageIds>} */
const $ = (id) => /** @type {any} */ (document.getElementById(id));
const transcript = $("transcript");
const spelling = $("spelling");
/** @typedef {{ start: number, end: number, text: string }} CorrectionSelection */
/** @typedef {{ before: string, after: string, start: number, end: number }} Replacement */
/** @type {CorrectionSelection | null} */
let selection = null;
let busy = false;
let ready = false;
let original = "";
/** @type {boolean | null} */
let lastDirty = null;
let composing = false;
/** @type {Replacement[]} */
const replacements = [];

function pendingSpelling() {
  return (
    selection &&
    selection.text === transcript.value &&
    spelling.value.trim() &&
    spelling.value.trim() !== selection.text.slice(selection.start, selection.end)
  );
}

/** @param {KeyboardEvent} event */
function compositionEvent(event) {
  return composing || event.isComposing || event.keyCode === 229;
}
document.addEventListener("compositionstart", () => {
  composing = true;
});
document.addEventListener("compositionend", () => {
  composing = false;
});

function updateActions() {
  const selected = selection && selection.text === transcript.value && selection.end > selection.start;
  // `selected` implies `selection` is set; tsc can't follow that alias on a `let`.
  $("selection-hint").textContent = selected
    ? i18n.t("correction.selectedHint", {
        text: `${/** @type {CorrectionSelection} */ (selection).text.slice(/** @type {CorrectionSelection} */ (selection).start, /** @type {CorrectionSelection} */ (selection).end).slice(0, 120)}${/** @type {CorrectionSelection} */ (selection).end - /** @type {CorrectionSelection} */ (selection).start > 120 ? "…" : ""}`,
      })
    : i18n.t("correction.selectionHint");
  $("replace").disabled = busy || !selected || !spelling.value.trim();
  $("remember").disabled = $("replace").disabled;
  $("copy").disabled = busy || !ready || !transcript.value.trim();
  $("undo").disabled = busy || !replacements.length;
  transcript.readOnly = busy || !ready;
  spelling.disabled = busy || !ready;
  $("always-replace").disabled = busy || !ready;
  $("cancel").disabled = busy;
  if (ready) {
    const dirty = transcript.value !== original || Boolean(pendingSpelling());
    if (dirty !== lastDirty) {
      earheart.send("correction:dirty", dirty);
      lastDirty = dirty;
    }
  }
}

function captureSelection() {
  if (document.activeElement !== transcript) return;
  // Word-wise keyboard selections often include a space or newline. Keep
  // those boundaries in the draft, replacing only the selected phrase itself.
  const selected = transcript.value.slice(transcript.selectionStart, transcript.selectionEnd);
  const start = transcript.selectionStart + selected.length - selected.trimStart().length;
  const end = transcript.selectionEnd - selected.length + selected.trimEnd().length;
  // Focus changes can emit select/keyup again without a new selection. Keep
  // a typed spelling until the user chooses another phrase or edits the text.
  if (
    selection?.text === transcript.value &&
    ((selection.start === start && selection.end === end) || (end <= start && pendingSpelling()))
  )
    return;
  selection = end > start ? { start, end, text: transcript.value } : null;
  spelling.value = selection ? transcript.value.slice(start, end) : "";
  updateActions();
}
transcript.addEventListener("select", captureSelection);
transcript.addEventListener("keyup", (event) => {
  if (!compositionEvent(event)) captureSelection();
});
transcript.addEventListener("mouseup", captureSelection);
transcript.addEventListener("input", () => {
  selection = null;
  spelling.value = "";
  // A direct edit begins a new undo history: old snapshots must never erase it.
  replacements.length = 0;
  updateActions();
});
spelling.addEventListener("input", updateActions);

/** @param {boolean} remember */
async function replace(remember) {
  if ($("replace").disabled) return;
  // Replace is disabled (checked above) unless a selection is held.
  const chosen = { .../** @type {CorrectionSelection} */ (selection) };
  const replacement = spelling.value.trim();
  busy = true;
  updateActions();
  try {
    if (remember) {
      const always = $("always-replace").checked;
      const heard = chosen.text.slice(chosen.start, chosen.end).trim();
      const result = await earheart.invoke(
        "correction:remember",
        always ? { spelling: replacement, heard } : { spelling: replacement }
      );
      if (!result.ok) throw i18n.refusal(result.error);
      showNote(
        always
          ? () => i18n.t("correction.aliasNote", { heard, replacement })
          : result.cleanupEnabled
            ? () => i18n.t("correction.rememberedNote")
            : () => i18n.t("correction.savedCleanupOff")
      );
    }
    transcript.value = chosen.text.slice(0, chosen.start) + replacement + chosen.text.slice(chosen.end);
    if (transcript.value !== chosen.text)
      replacements.push({ before: chosen.text, after: transcript.value, start: chosen.start, end: chosen.end });
    selection = null;
    spelling.value = "";
    $("always-replace").checked = false;
    $("status").textContent = remember
      ? i18n.t("correction.replacedRemembered", { replacement })
      : i18n.t("correction.replacedOnce");
    transcript.focus();
    transcript.setSelectionRange(chosen.start + replacement.length, chosen.start + replacement.length);
  } catch (err) {
    $("status").textContent = i18n.t("correction.replaceFailed", { message: i18n.errorText(err) });
  } finally {
    busy = false;
    updateActions();
  }
}
$("replace").addEventListener("click", () => replace(false));
$("remember").addEventListener("click", () => replace(true));
$("undo").addEventListener("click", () => {
  if ($("undo").disabled) return;
  // Undo is disabled (checked above) while the list is empty.
  const previous = /** @type {Replacement} */ (replacements.pop());
  if (transcript.value !== previous.after) {
    replacements.length = 0;
    updateActions();
    return;
  }
  transcript.value = previous.before;
  selection = null;
  spelling.value = "";
  $("status").textContent = i18n.t("correction.undone");
  transcript.focus();
  transcript.setSelectionRange(previous.start, previous.end);
  updateActions();
});
spelling.addEventListener("keydown", (event) => {
  if (compositionEvent(event)) return;
  if (event.key === "Enter" && !event.ctrlKey && !event.metaKey) {
    event.preventDefault();
    replace(true);
  }
});

async function copy() {
  if ($("copy").disabled) return;
  if (pendingSpelling()) {
    $("status").textContent = i18n.t("correction.applyFirst");
    $("remember").focus();
    return;
  }
  busy = true;
  updateActions();
  try {
    const result = await earheart.invoke("transcript:copy", transcript.value);
    if (!result.ok) throw i18n.refusal(result.error);
    // The handler answers nothing; a close main refuses (main/ipc-guard.js)
    // answers { ok: false, error }, which keeps the draft.
    const closed = /** @type {IpcFailure | undefined} */ (await earheart.invoke("correction:close"));
    if (closed?.ok === false) throw i18n.refusal(closed.error || i18n.t("correction.closeFailed"));
  } catch (err) {
    $("status").textContent = i18n.t("correction.copyFailed", { message: i18n.errorText(err) });
  } finally {
    busy = false;
    updateActions();
  }
}
$("copy").addEventListener("click", copy);
// Cancel and Esc close without copying; a refused close says so.
async function close() {
  const closed = /** @type {IpcFailure | undefined} */ (await earheart.invoke("correction:close"));
  if (closed?.ok === false) $("status").textContent = closed.error || i18n.t("correction.closeFailed");
}
$("cancel").addEventListener("click", close);
document.addEventListener("keydown", (event) => {
  if (compositionEvent(event)) return;
  if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
    event.preventDefault();
    copy();
  }
  if (event.key === "Escape" && !busy) {
    event.preventDefault();
    if (document.activeElement === spelling) {
      const start = selection?.start ?? transcript.selectionStart;
      selection = null;
      spelling.value = "";
      transcript.focus();
      transcript.setSelectionRange(start, start);
      $("status").textContent = i18n.t("correction.pendingCancelled");
      updateActions();
    } else close();
  }
});
earheart.on("correction:notice", (notice) => {
  $("status").textContent = typeof notice === "string" ? notice : i18n.t("correction.otherTranscript");
});
// The dictionary note and the selection hint follow a language change; a
// status line already shown keeps its language until the next one.
/** @type {(() => string) | null} */
let noteText = null;
/** @param {() => string} text */
function showNote(text) {
  noteText = text;
  $("dictionary-note").textContent = text();
}
i18n.onChange(() => {
  updateActions();
  if (noteText) $("dictionary-note").textContent = noteText();
});
updateActions();
(async () => {
  try {
    const data = await earheart.invoke("correction:get");
    // A get main refuses (main/ipc-guard.js) answers { ok: false, error }; it
    // is no empty transcript to edit.
    const refused = /** @type {IpcFailure} */ (/** @type {unknown} */ (data));
    if (refused?.ok === false) throw i18n.refusal(refused.error);
    transcript.value = data.text || "";
    original = transcript.value;
    ready = true;
    showNote(data.cleanupEnabled ? () => i18n.t("correction.introNote") : () => i18n.t("correction.introNoteOff"));
    if (!data.text) $("status").textContent = i18n.t("correction.empty");
    updateActions();
    transcript.focus();
    transcript.setSelectionRange(0, 0);
  } catch (err) {
    $("status").textContent = i18n.t("correction.openFailed", { message: i18n.errorText(err) });
  }
})();
