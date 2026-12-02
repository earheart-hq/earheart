// Settings: transcript history and kept recordings.

/* ---------- history ---------- */

const HISTORY_PAGE_SIZE = 5;
let historyPage = 0; // 0 = the newest page
let historyQuery = ""; // what the search field filters by; "" = everything
// Each render asks main for one page; only the newest request may draw it, so
// a slow answer for an older query or page can't land under the current one.
let historyRequest = 0;
let historyRender;

function historyCopyButton(label, value, report) {
  const button = document.createElement("button");
  button.className = "copy";
  button.textContent = label;
  button.addEventListener("click", async () => {
    report("");
    try {
      const result = await earheart.invoke("transcript:copy", value);
      if (!result.ok) throw new Error(result.error);
      button.textContent = i18n.t("rt.copied");
      setTimeout(() => (button.textContent = label), 1200);
    } catch (err) { report(`Could not copy: ${err.message}`); }
  });
  return button;
}

// The single line shown in place of cards: nothing saved, nothing matching,
// or the search itself failing. Always text — the query is the user's.
function historyNotice(message) {
  const li = document.createElement("li");
  const span = document.createElement("span");
  span.className = "muted";
  span.textContent = message;
  li.appendChild(span);
  $("history-list").replaceChildren(li);
}

function renderHistory() {
  historyRender = renderHistoryPage(++historyRequest);
  return historyRender;
}

// Every change rebuilds the list (a dictation, a delete), so keyboard focus
// inside it would fall to <body> (L2). Remember which entry and which of its
// controls held it, and put it back on the same control, or, when that entry
// is gone, the card now in its place, else the search field. Focus elsewhere
// is left alone: a dictation landing must not pull it into History.
// A delete disables its button (which drops focus) before the redraw, so it
// hands the spot over here first.
let historyHeldFocus = null;
function historyFocus(list) {
  const active = document.activeElement;
  if (!active || active === list || !list.contains(active)) return null;
  const li = active.closest("li[data-id]");
  if (!li) return { id: null, index: 0 };
  const peers = [...li.querySelectorAll(active.tagName)].filter((el) => el.className === active.className);
  return {
    id: li.dataset.id,
    index: [...list.children].indexOf(li),
    tag: active.tagName,
    className: active.className,
    nth: peers.indexOf(active),
  };
}
function restoreHistoryFocus(list, focus) {
  if (!focus) return;
  const cards = [...list.children].filter((li) => li.dataset.id);
  const same = cards.find((li) => li.dataset.id === focus.id);
  let target = same
    ? [...same.querySelectorAll(focus.tag)].filter((el) => el.className === focus.className)[focus.nth]
    : null;
  if (!target || target.disabled) {
    const card = same || cards[Math.min(focus.index, cards.length - 1)];
    target = card?.querySelector("button:not(:disabled)");
  }
  (target || $("history-search")).focus({ preventScroll: true });
}

async function renderHistoryPage(request) {
  const query = historyQuery;
  let res;
  try {
    res = await earheart.invoke("history:search", {
      query, offset: historyPage * HISTORY_PAGE_SIZE, limit: HISTORY_PAGE_SIZE,
    });
  } catch (err) {
    res = { ok: false, error: err.message };
  }
  if (request !== historyRequest) return; // superseded by a newer query, page or change
  // The entry being played was deleted, expired, cleared or paged away: stop
  // it and let go of its audio.
  if (activePlayer && !(res?.ok && res.entries.some((entry) => entry.id === activePlayer.id && entry.audio === "kept"))) {
    releasePlayer();
  }
  const list = $("history-list");
  const pager = $("history-pager");
  const focus = historyFocus(list) || (document.activeElement === document.body ? historyHeldFocus : null);
  historyHeldFocus = null;

  if (!res?.ok) {
    pager.hidden = true;
    historyNotice(`Could not search History: ${res?.error || "unknown error"}`);
    restoreHistoryFocus(list, focus);
    return;
  }
  // Main pulls an offset past the last match back to the last page (after a
  // delete, a clear or a narrower query), so follow it.
  historyPage = Math.floor(res.offset / HISTORY_PAGE_SIZE);
  const pages = Math.max(1, Math.ceil(res.total / HISTORY_PAGE_SIZE));
  pager.hidden = pages <= 1;

  if (res.total === 0) {
    historyNotice(res.all === 0 || !query.trim() ? "No transcriptions yet." : `No transcriptions match “${query.trim()}”.`);
    restoreHistoryFocus(list, focus);
    return;
  }
  list.replaceChildren();

  const start = res.offset;
  const slice = res.entries;
  $("history-range").textContent = i18n.t(query.trim() ? "rt.historyRangeMatching" : "rt.historyRange", { from: start + 1, to: start + slice.length, total: res.total });
  $("history-newer").disabled = historyPage === 0;
  $("history-older").disabled = historyPage >= pages - 1;

  for (const item of slice) {
    const li = document.createElement("li");
    const text = document.createElement("div");
    text.className = "text";
    text.textContent = item.text;
    const meta = document.createElement("div");
    meta.className = "meta";
    const when = document.createElement("span");
    // `incomplete` means the engine stopped part-way and this is what was
    // recovered — the entry has to say so long after the notification went.
    when.textContent = `${new Date(item.at).toLocaleString(i18n.locale)}${item.cleaned ? i18n.t("rt.tagCleaned") : ""}${
      item.incomplete ? i18n.t("rt.tagIncomplete") : ""
    }${item.audio === "unreadable" ? i18n.t("rt.tagRecordingUnreadable") : ""}`;
    const feedback = document.createElement("span");
    feedback.className = "status err";
    feedback.setAttribute("role", "status");
    const report = (message) => { feedback.textContent = message; };
    const actions = document.createElement("span");
    actions.className = "actions";
    actions.append(historyCopyButton("Copy", item.text, report));
    const correct = document.createElement("button");
    correct.textContent = i18n.t("rt.correct");
    correct.addEventListener("click", async () => {
      report("");
      try {
        const result = await earheart.invoke("correction:open", { id: item.id });
        if (!result.ok) throw new Error(result.error);
      } catch (err) { report(err.message); }
    });
    actions.append(correct);
    if (item.cleaned && typeof item.raw === "string" && item.raw !== item.text) {
      const copyOriginal = historyCopyButton("Copy original", item.raw, report);
      copyOriginal.title = i18n.t("rt.copyTheTranscriptBeforeCleanup");
      actions.append(copyOriginal);
    }
    if (item.audio === "kept") actions.append(...recordingButtons(item, li, report));
    actions.append(historyDeleteButton(item, report));
    meta.append(when, actions);
    li.dataset.id = item.id;
    li.append(text, meta);
    const retry = retryBlock(item, report);
    if (retry) li.append(retry);
    li.append(feedback);
    list.appendChild(li);
    // Still playing this entry's recording from before the redraw: keep it.
    if (activePlayer?.id === item.id) li.insertBefore(activePlayer.audio, li.querySelector(".meta"));
    // The card is laid out as soon as it is attached (the History section is
    // always visible), so overflow past the 3-line clamp is measurable here.
    if (text.scrollHeight > text.clientHeight + 1) {
      const more = document.createElement("button");
      more.className = "more";
      more.textContent = i18n.t("rt.showMore");
      more.setAttribute("aria-expanded", "false");
      more.addEventListener("click", () => {
        const open = li.classList.toggle("expanded");
        more.textContent = open ? "Show less" : "Show more";
        more.setAttribute("aria-expanded", String(open));
      });
      actions.prepend(more);
    }
  }
  restoreHistoryFocus(list, focus);
}

/* ---------- kept recordings (#343) ---------- */

// The one recording playing (or loaded) in History: { id, audio, url }.
// Released — paused, detached, its blob URL revoked — whenever its entry
// leaves the page, is deleted, or another recording starts.
let activePlayer = null;
// Bumped by every Play and every release: a recording that finishes loading
// after a newer Play, a delete or a clear belongs to nobody and is dropped,
// so at most one player (and one blob URL) ever exists.
let playGeneration = 0;

function releasePlayer() {
  playGeneration += 1;
  if (!activePlayer) return;
  const { audio, url } = activePlayer;
  activePlayer = null;
  audio.pause();
  audio.removeAttribute("src");
  audio.load();
  audio.remove();
  URL.revokeObjectURL(url);
}

// What a failed recording action tells the user, by the error main returned.
function recordingError(code) {
  switch (code) {
    case "missing": return "This recording is no longer kept.";
    case "unreadable": return "This recording can't be read: it is damaged, or the key that protects it isn't available. You can delete it.";
    case "insecure": return "Recordings can't be read without the system keyring.";
    case "busy": return "Another retranscription is still running. Try again when it finishes.";
    case "dictating": return "Finish the current dictation, then try again.";
    default: return `Something went wrong (${code}).`;
  }
}

function recordingButtons(item, li, report) {
  const play = document.createElement("button");
  play.className = "play";
  play.type = "button";
  play.textContent = i18n.t("rt.play");
  play.title = i18n.t("rt.playTheRecording");
  play.addEventListener("click", async () => {
    report("");
    if (activePlayer?.id === item.id) {
      activePlayer.audio.play().catch(() => {});
      return;
    }
    releasePlayer();
    const ticket = playGeneration;
    play.disabled = true;
    let res;
    try {
      res = await earheart.invoke("history:audio-get", item.id);
    } catch (err) {
      res = { ok: false, error: err.message };
    }
    play.disabled = false;
    // Another Play, a delete or a clear came first, or the card was redrawn
    // away while this loaded: it isn't wanted any more.
    if (ticket !== playGeneration || !li.isConnected) return;
    if (!res?.ok) return report(recordingError(res?.error || "unknown error"));
    const url = URL.createObjectURL(new Blob([res.wav], { type: "audio/wav" }));
    const audio = document.createElement("audio");
    audio.className = "player";
    audio.controls = true; // play, pause and seek
    audio.preload = "auto";
    audio.src = url;
    audio.setAttribute("aria-label", "Recording of this transcription");
    audio.addEventListener("error", () => {
      if (activePlayer?.audio === audio) { releasePlayer(); report(recordingError("unreadable")); }
    });
    activePlayer = { id: item.id, audio, url };
    li.insertBefore(audio, li.querySelector(".meta"));
    audio.play().catch(() => {});
  });

  const exportButton = document.createElement("button");
  exportButton.className = "export";
  exportButton.type = "button";
  exportButton.textContent = i18n.t("rt.export");
  exportButton.title = i18n.t("rt.saveTheRecordingAsA");
  exportButton.addEventListener("click", async () => {
    report("");
    exportButton.disabled = true;
    let res;
    try {
      res = await earheart.invoke("history:audio-export", item.id);
    } catch (err) {
      res = { ok: false, error: err.message };
    }
    exportButton.disabled = false;
    if (res?.ok || res?.cancelled) return;
    report(res?.error === "missing" || res?.error === "unreadable" || res?.error === "insecure"
      ? recordingError(res.error)
      : `Couldn't save the file (${res?.error || "unknown error"}). Choose another folder and try again.`);
  });

  const again = document.createElement("button");
  again.className = "retranscribe";
  again.type = "button";
  again.textContent = i18n.t("rt.retranscribe");
  again.title = i18n.t("rt.transcribeTheRecordingAgainWith");
  again.addEventListener("click", async () => {
    report("");
    again.disabled = true;
    again.textContent = i18n.t("rt.retranscribing");
    let res;
    try {
      res = await earheart.invoke("history:retranscribe", item.id);
    } catch (err) {
      res = { ok: false, error: err.message };
    }
    // A stored result redraws the page (history:changed); otherwise say why.
    if (!res?.ok && !res?.retry) {
      again.disabled = false;
      again.textContent = i18n.t("rt.retranscribe");
      report(recordingError(res?.error || "unknown error"));
    } else if (res?.ok === false) {
      again.disabled = false;
      again.textContent = i18n.t("rt.retranscribe");
      report(`Couldn't save the retranscription (${res.error}).`);
    }
  });
  return [play, exportButton, again];
}

// The latest retranscription of an entry, under its original: what it said,
// or why there is nothing (failed, or cancelled by a new dictation).
function retryBlock(item, report) {
  const retry = item.retry;
  if (!retry || typeof retry !== "object") return null;
  const box = document.createElement("div");
  box.className = "retry";
  const head = document.createElement("div");
  head.className = "retry-head";
  const when = retry.at ? new Date(retry.at).toLocaleString() : "";
  if (retry.status === "done") {
    head.textContent = `${i18n.t("rt.retranscribedWhen", { when })}${retry.cleaned ? i18n.t("rt.tagCleaned") : ""}${retry.incomplete ? i18n.t("rt.tagIncomplete") : ""}`;
    const text = document.createElement("div");
    text.className = "retry-text";
    text.textContent = retry.text || "(no speech found)";
    box.append(head, text);
    if (retry.text) {
      const copy = historyCopyButton("Copy retranscription", retry.text, report);
      copy.classList.add("retry-copy");
      box.append(copy);
    }
  } else if (retry.status === "cancelled") {
    head.textContent = i18n.t("rt.retranscriptionWhenWasCancelledBy", { when });
    box.append(head);
  } else {
    head.textContent = `Retranscription ${when} failed: ${retry.error || "unknown error"}`;
    box.append(head);
  }
  return box;
}

function historyNoticeAfterDelete(message) {
  const status = $("history-clear-status");
  status.textContent = "";
  status.hidden = false;
  status.textContent = message;
}

function formatMegabytes(bytes) {
  const mb = bytes / (1024 * 1024);
  return mb >= 10 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`;
}

// The Keep recordings card: whether it can be on here, what is kept, and
// anything that went wrong keeping it.
let recordingsRequest = 0;
async function renderRecordingsStatus() {
  const request = ++recordingsRequest;
  let status;
  try {
    status = await earheart.invoke("recordings:status");
  } catch {
    status = null;
  }
  if (request !== recordingsRequest || !status) return;
  const keep = $("recordings-keep");
  const reason = $("recordings-reason");
  const historyOn = $("history-enabled").checked;
  // Fail closed: no secure storage, no turning it on (main refuses too).
  keep.disabled = !status.secure && !keep.checked;
  const reasons = [];
  if (!status.secure) reasons.push(status.reason || "Secure storage isn't available, so recordings can't be kept.");
  else if (!historyOn) reasons.push("Turn on History to keep recordings: each one is kept with its transcription.");
  reason.textContent = reasons.join(" ");
  reason.hidden = reasons.length === 0;

  $("recordings-usage").textContent = status.count
    ? `${status.count} recording${status.count === 1 ? "" : "s"} · ${formatMegabytes(status.bytes)}`
    : "No recordings kept";
  $("recordings-clear").disabled = status.count === 0 && status.key !== "lost" && status.key !== "locked";

  const problems = [];
  if (status.key === "locked") problems.push("Kept recordings can't be read: the system keyring that protects them is locked or was replaced. Unlock it, then restart Earheart to play them again; otherwise delete them to keep new ones.");
  if (status.key === "lost") problems.push("The key for kept recordings is missing, so they can't be read. Delete all recordings to start keeping new ones.");
  if (status.lastError && !["insecure", "locked", "lost"].includes(status.lastError.code)) {
    problems.push(status.lastError.code === "too-large"
      ? "The last recording was bigger than the size limit, so it wasn't kept. Its transcription is in History."
      : status.lastError.code === "over-limit"
        ? "The last recording wasn't kept: older recordings over the size limit couldn't be deleted (something may be holding them open). Its transcription is in History."
        : `The last recording couldn't be kept (${status.lastError.code}). Check free disk space; its transcription is in History.`);
  }
  const line = $("recordings-status");
  line.textContent = problems.join(" ");
  line.hidden = problems.length === 0;
}

$("recordings-clear").addEventListener("click", async () => {
  const question = "Delete all kept recordings? Transcriptions stay in History. This can't be undone.";
  if (!(await confirmDialog(question, { confirmLabel: i18n.t("rt.delete"), danger: true }))) return;
  releasePlayer();
  let res;
  try {
    res = await earheart.invoke("recordings:clear");
  } catch (err) {
    res = { ok: false, error: err.message };
  }
  await renderRecordingsStatus();
  if (!res?.ok) {
    const line = $("recordings-status");
    line.hidden = false;
    line.textContent = i18n.t("rt.someRecordingsCouldntBeDeleted", { error: res?.error || i18n.t("rt.unknownError") });
  }
  renderHistory();
});

$("history-enabled").addEventListener("change", () => renderRecordingsStatus());

// Deletes one entry, gated like Clear history: it is gone for good. A failed
// delete keeps the card and says why on it; a successful one redraws the
// current page (main keeps the pager in range), not the newest.
function historyDeleteButton(item, report) {
  const button = document.createElement("button");
  button.className = "delete danger";
  button.textContent = i18n.t("rt.delete");
  button.title = i18n.t("rt.deleteThisTranscription");
  button.addEventListener("click", async () => {
    report("");
    // Its kept recording goes with it (main/ipc.js history:delete): say so.
    const question = item.audio
      ? "Delete this transcription and its kept recording? This can't be undone."
      : "Delete this transcription? This can't be undone.";
    if (!(await confirmDialog(question, { confirmLabel: i18n.t("rt.delete"), danger: true }))) return;
    // Deleted mid-playback: stop and release it before the audio goes.
    if (activePlayer?.id === item.id) releasePlayer();
    historyHeldFocus = historyFocus($("history-list"));
    button.disabled = true;
    let res;
    try {
      res = await earheart.invoke("history:delete", item.id);
    } catch (err) {
      res = { ok: false, error: err.message };
    }
    if (res?.ok) {
      if (res.audioError) {
        historyNoticeAfterDelete(`Deleted. Its recording couldn't be deleted yet (${res.audioError}); Earheart will try again.`);
      }
      renderHistory();
      return;
    }
    button.disabled = false;
    // The card stays: so does the focus.
    if (document.activeElement === document.body) button.focus({ preventScroll: true });
    historyHeldFocus = null;
    report(historyEntryDeleteError(res?.error || "unknown error"));
  });
  return button;
}

// Typing filters as you go; each keystroke cancels any answer still on its
// way, and the request itself waits for a pause.
let historySearchTimer = null;
$("history-search").addEventListener("input", (event) => {
  historyQuery = event.target.value;
  historyPage = 0;
  historyRequest += 1;
  clearTimeout(historySearchTimer);
  historySearchTimer = setTimeout(renderHistory, 150);
});

$("history-newer").addEventListener("click", () => {
  historyPage -= 1;
  renderHistory();
});

$("history-older").addEventListener("click", () => {
  historyPage += 1;
  renderHistory();
});

// What a failed delete (Clear history, or one entry) tells the user to do, by
// the reason it failed: a file held open (Windows, an antivirus scan, a
// backup) can be changed once it's let go; a refused write (permissions, a
// locked file attribute) can't until that's fixed.
function historyFileAdvice(code) {
  return code === "EBUSY"
    ? "Close anything that might be using the history file, such as a backup or antivirus scan, and try again."
    : "Check that you can change files in Earheart's settings folder, then try again.";
}

function historyClearError(code) {
  return `Couldn't delete the saved transcriptions, so they're still on this computer (${code}). ${historyFileAdvice(code)}`;
}

function historyEntryDeleteError(code) {
  return `Couldn't delete this transcription, so it's still on this computer (${code}). ${historyFileAdvice(code)}`;
}

$("history-clear").addEventListener("click", async () => {
  // Unlike a removed model, cleared history is gone for good — gate it the
  // same way model removal already is. Every kept recording goes with it
  // (main/ipc.js history:clear), so the question says so.
  const question = "Clear all saved transcriptions and any kept recordings? This can't be undone.";
  if (!(await confirmDialog(question, { confirmLabel: i18n.t("rt.delete"), danger: true }))) return;
  const res = await earheart.invoke("history:clear");
  // A failed delete left the transcripts on disk: say so, and keep showing
  // them so the user can try again (#287).
  const status = $("history-clear-status");
  // Emptied first, so a second failure in a row is announced again.
  status.textContent = "";
  status.hidden = res?.ok !== false;
  if (!status.hidden) status.textContent = historyClearError(res.error);
  else if (res?.audioError) {
    status.hidden = false;
    status.textContent = i18n.t("rt.clearedTheTranscriptionsButSome", { audioError: res.audioError });
  }
  releasePlayer();
  renderHistory();
  renderRecordingsStatus();
});

// The History section is always on the panel now, so keep it live. A new
// dictation snaps back to the newest page so it is immediately visible.
// `{ updated: true }` marks a change to entries already listed (a
// retranscription, a recording kept, pruned or deleted): stay on the page.
earheart.on("history:changed", (change) => {
  if (!change?.updated) historyPage = 0;
  renderHistory();
  renderRecordingsStatus();
});

