// Settings: transcript history and kept recordings.

import { $ } from "../forms/dom.js";
import { settingsNavigation } from "./state.js";
import { invokeSafe } from "./request.js";

/** Which control in which card held focus before a redraw (historyFocus).
 * @typedef {{ id: string | null | undefined, index: number, tag?: string, className?: string, nth?: number }} HistoryFocus */
/** Shows a message on an entry's card ("" clears it).
 * @typedef {(message: string) => void} HistoryReport */

/* ---------- history ---------- */

const HISTORY_PAGE_SIZE = 5;
let historyPage = 0; // 0 = the newest page
let historyQuery = ""; // what the search field filters by; "" = everything
// Each render asks main for one page; only the newest request may draw it, so
// a slow answer for an older query or page can't land under the current one.
let historyRequest = 0;
/** The latest render, until it settles; undefined before the first.
 * @type {Promise<void> | undefined} */
export let historyRender;

/**
 * @param {string} label
 * @param {string} value
 * @param {HistoryReport} report
 */
function historyCopyButton(label, value, report) {
  const button = document.createElement("button");
  button.className = "copy";
  button.textContent = label;
  button.addEventListener("click", async () => {
    report("");
    try {
      const result = await earheart.invoke("transcript:copy", value);
      if (!result.ok) throw i18n.refusal(result.error);
      button.textContent = i18n.t("rt.copied");
      setTimeout(() => (button.textContent = label), 1200);
    } catch (err) {
      report(i18n.t("history.copyFailed", { message: i18n.errorText(err) }));
    }
  });
  return button;
}

// The single line shown in place of cards: nothing saved, nothing matching,
// or the search itself failing. Always text — the query is the user's.
/** @param {string} message */
function historyNotice(message) {
  const li = document.createElement("li");
  const span = document.createElement("span");
  span.className = "muted";
  span.textContent = message;
  li.appendChild(span);
  $("history-list").replaceChildren(li);
}

export function renderHistory() {
  historyRender = renderHistoryPage(++historyRequest);
  return historyRender;
}

/**
 * @param {string} query
 * @param {string | null | undefined} entryId
 * @param {number} navigationVersion
 */
export async function navigateHistory(query, entryId, navigationVersion) {
  historyQuery = query.slice(0, 200);
  $("history-search").value = historyQuery;
  historyPage = 0;
  if (entryId) {
    const page = await earheart.invoke("history:search", { query: historyQuery, limit: 50 });
    if (navigationVersion !== settingsNavigation) return;
    const index = page.ok ? page.entries.findIndex((item) => item.id === entryId) : -1;
    if (index >= 0) historyPage = Math.floor(index / HISTORY_PAGE_SIZE);
  }
  await renderHistory();
  if (navigationVersion !== settingsNavigation) return;
  const card = /** @type {HTMLElement[]} */ ([...$("history-list").children]).find(
    (item) => item.dataset.id === entryId
  );
  if (card) {
    card.tabIndex = -1;
    card.focus();
    card.scrollIntoView({ block: "center" });
  } else {
    $("history-search").focus();
    if (entryId) {
      $("history-clear-status").hidden = false;
      $("history-clear-status").textContent = i18n.t("rt.historyEntryNotInResults");
    }
  }
}

// Every change rebuilds the list (a dictation, a delete), so keyboard focus
// inside it would fall to <body> (L2). Remember which entry and which of its
// controls held it, and put it back on the same control, or, when that entry
// is gone, the card now in its place, else the search field. Focus elsewhere
// is left alone: a dictation landing must not pull it into History.
// A delete disables its button (which drops focus) before the redraw, so it
// hands the spot over here first.
/** @type {HistoryFocus | null} */
let historyHeldFocus = null;
/**
 * @param {HTMLElement} list
 * @returns {HistoryFocus | null}
 */
function historyFocus(list) {
  const active = document.activeElement;
  if (!active || active === list || !list.contains(active)) return null;
  const li = /** @type {HTMLLIElement | null} */ (active.closest("li[data-id]"));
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
/**
 * @param {HTMLElement} list
 * @param {HistoryFocus | null} focus
 */
function restoreHistoryFocus(list, focus) {
  if (!focus) return;
  const cards = /** @type {HTMLElement[]} */ ([...list.children]).filter((li) => li.dataset.id);
  const same = cards.find((li) => li.dataset.id === focus.id);
  // A card matched by id is one historyFocus read a control in, so tag and nth are set.
  /** @type {(HTMLElement & { disabled?: boolean }) | null | undefined} */
  let target = same
    ? [.../** @type {NodeListOf<HTMLElement>} */ (same.querySelectorAll(/** @type {string} */ (focus.tag)))].filter(
        (el) => el.className === focus.className
      )[/** @type {number} */ (focus.nth)]
    : null;
  if (!target || target.disabled) {
    const card = same || cards[Math.min(focus.index, cards.length - 1)];
    target = /** @type {HTMLButtonElement | null | undefined} */ (card?.querySelector("button:not(:disabled)"));
  }
  (target || $("history-search")).focus({ preventScroll: true });
}

/** @param {number} request */
async function renderHistoryPage(request) {
  const query = historyQuery;
  /** @type {IpcReplyOf<"history:search">} */
  let res;
  try {
    res = await earheart.invoke("history:search", {
      query,
      offset: historyPage * HISTORY_PAGE_SIZE,
      limit: HISTORY_PAGE_SIZE,
    });
  } catch (err) {
    res = { ok: false, error: i18n.errorText(err) };
  }
  if (request !== historyRequest) return; // superseded by a newer query, page or change
  // The entry being played was deleted, expired, cleared or paged away: stop
  // it and let go of its audio.
  if (
    activePlayer &&
    // activePlayer is checked just above; some() runs before anything can release it.
    !(
      res?.ok &&
      res.entries.some(
        (entry) => entry.id === /** @type {{ id: string }} */ (activePlayer).id && entry.audio === "kept"
      )
    )
  ) {
    releasePlayer();
  }
  const list = $("history-list");
  const pager = $("history-pager");
  const focus = historyFocus(list) || (document.activeElement === document.body ? historyHeldFocus : null);
  historyHeldFocus = null;

  if (!res?.ok) {
    pager.hidden = true;
    historyNotice(i18n.t("history.searchFailed", { error: res?.error || i18n.t("rt.unknownError") }));
    restoreHistoryFocus(list, focus);
    return;
  }
  // Main pulls an offset past the last match back to the last page (after a
  // delete, a clear or a narrower query), so follow it.
  historyPage = Math.floor(res.offset / HISTORY_PAGE_SIZE);
  const pages = Math.max(1, Math.ceil(res.total / HISTORY_PAGE_SIZE));
  pager.hidden = pages <= 1;

  if (res.total === 0) {
    historyNotice(
      res.all === 0 || !query.trim() ? i18n.t("history.empty") : i18n.t("history.noMatch", { query: query.trim() })
    );
    restoreHistoryFocus(list, focus);
    return;
  }
  list.replaceChildren();

  const start = res.offset;
  const slice = res.entries;
  $("history-range").textContent = i18n.t(query.trim() ? "rt.historyRangeMatching" : "rt.historyRange", {
    from: start + 1,
    to: start + slice.length,
    total: res.total,
  });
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
    /** @type {HistoryReport} */
    const report = (message) => {
      feedback.textContent = message;
    };
    const actions = document.createElement("span");
    actions.className = "actions";
    actions.append(historyCopyButton(i18n.t("history.copy"), item.text, report));
    const correct = document.createElement("button");
    correct.textContent = i18n.t("rt.correct");
    correct.addEventListener("click", async () => {
      report("");
      try {
        const result = await earheart.invoke("correction:open", { id: item.id });
        if (!result.ok) throw i18n.refusal(result.error);
      } catch (err) {
        report(i18n.errorText(err));
      }
    });
    actions.append(correct);
    if (item.cleaned && typeof item.raw === "string" && item.raw !== item.text) {
      const copyOriginal = historyCopyButton(i18n.t("history.copyOriginal"), item.raw, report);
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
        more.textContent = open ? i18n.t("history.showLess") : i18n.t("rt.showMore");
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
/** @type {{ id: string, audio: HTMLAudioElement, url: string } | null} */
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
/** @param {string} code */
function recordingError(code) {
  switch (code) {
    case "missing":
      return i18n.t("history.recordingMissing");
    case "unreadable":
      return i18n.t("history.recordingUnreadable");
    case "insecure":
      return i18n.t("history.recordingInsecure");
    case "busy":
      return i18n.t("history.retranscribeBusy");
    case "dictating":
      return i18n.t("history.finishDictation");
    default:
      return i18n.t("history.somethingWentWrong", { code });
  }
}

/**
 * @param {IpcHistoryEntry} item
 * @param {HTMLLIElement} li
 * @param {HistoryReport} report
 */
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
    /** @type {IpcReplyOf<"history:audio-get">} */
    let res;
    try {
      res = await earheart.invoke("history:audio-get", item.id);
    } catch (err) {
      res = { ok: false, error: i18n.errorText(err) };
    }
    play.disabled = false;
    // Another Play, a delete or a clear came first, or the card was redrawn
    // away while this loaded: it isn't wanted any more.
    if (ticket !== playGeneration || !li.isConnected) return;
    if (!res?.ok) return report(recordingError(res?.error || i18n.t("rt.unknownError")));
    // IPC delivers the bytes in a plain ArrayBuffer, never a shared one.
    const url = URL.createObjectURL(
      new Blob([/** @type {Uint8Array<ArrayBuffer>} */ (res.wav)], { type: "audio/wav" })
    );
    const audio = document.createElement("audio");
    audio.className = "player";
    audio.controls = true; // play, pause and seek
    audio.preload = "auto";
    audio.src = url;
    audio.setAttribute("aria-label", i18n.t("history.recordingLabel"));
    audio.addEventListener("error", () => {
      if (activePlayer?.audio === audio) {
        releasePlayer();
        report(recordingError("unreadable"));
      }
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
    // Any of the reply's shapes: a success, a failure, or a cancelled save dialog.
    /** @type {{ ok: boolean, error?: string, cancelled?: boolean }} */
    let res;
    try {
      res = await earheart.invoke("history:audio-export", item.id);
    } catch (err) {
      res = { ok: false, error: i18n.errorText(err) };
    }
    exportButton.disabled = false;
    if (res?.ok || res?.cancelled) return;
    report(
      res?.error === "missing" || res?.error === "unreadable" || res?.error === "insecure"
        ? recordingError(res.error)
        : i18n.t("history.exportFailed", { error: res?.error || i18n.t("rt.unknownError") })
    );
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
    /** @type {IpcRetranscribeResult} */
    let res;
    try {
      res = await earheart.invoke("history:retranscribe", item.id);
    } catch (err) {
      res = { ok: false, error: i18n.errorText(err) };
    }
    // A stored result redraws the page (history:changed); otherwise say why.
    if (!res?.ok && !res?.retry) {
      again.disabled = false;
      again.textContent = i18n.t("rt.retranscribe");
      report(recordingError(res?.error || i18n.t("rt.unknownError")));
    } else if (res?.ok === false) {
      again.disabled = false;
      again.textContent = i18n.t("rt.retranscribe");
      report(i18n.t("history.retranscribeSaveFailed", { error: res.error }));
    }
  });
  return [play, exportButton, again];
}

// The latest retranscription of an entry, under its original: what it said,
// or why there is nothing (failed, or cancelled by a new dictation).
/**
 * @param {IpcHistoryEntry} item
 * @param {HistoryReport} report
 */
function retryBlock(item, report) {
  const retry = item.retry;
  if (!retry || typeof retry !== "object") return null;
  const box = document.createElement("div");
  box.className = "retry";
  const head = document.createElement("div");
  head.className = "retry-head";
  const when = retry.at ? new Date(retry.at).toLocaleString(i18n.locale) : "";
  if (retry.status === "done") {
    head.textContent = `${i18n.t("rt.retranscribedWhen", { when })}${retry.cleaned ? i18n.t("rt.tagCleaned") : ""}${retry.incomplete ? i18n.t("rt.tagIncomplete") : ""}`;
    const text = document.createElement("div");
    text.className = "retry-text";
    text.textContent = retry.text || i18n.t("history.noSpeech");
    box.append(head, text);
    if (retry.text) {
      const copy = historyCopyButton(i18n.t("history.copyRetranscription"), retry.text, report);
      copy.classList.add("retry-copy");
      box.append(copy);
    }
  } else if (retry.status === "cancelled") {
    head.textContent = i18n.t("rt.retranscriptionWhenWasCancelledBy", { when });
    box.append(head);
  } else {
    head.textContent = i18n.t("history.retranscribeFailed", { when, error: retry.error || i18n.t("rt.unknownError") });
    box.append(head);
  }
  return box;
}

/** @param {string} message */
function historyNoticeAfterDelete(message) {
  const status = $("history-clear-status");
  status.textContent = "";
  status.hidden = false;
  status.textContent = message;
}

/** @param {number} bytes */
function formatMegabytes(bytes) {
  const mb = bytes / (1024 * 1024);
  return mb >= 10 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`;
}

// The Keep recordings card: whether it can be on here, what is kept, and
// anything that went wrong keeping it.
let recordingsRequest = 0;
export async function renderRecordingsStatus() {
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
  if (!status.secure) reasons.push(status.reason || i18n.t("history.recordingsInsecure"));
  else if (!historyOn) reasons.push(i18n.t("history.recordingsNeedHistory"));
  reason.textContent = reasons.join(" ");
  reason.hidden = reasons.length === 0;

  $("recordings-usage").textContent = status.count
    ? i18n.t("history.recordingsUsage", { count: status.count, size: formatMegabytes(status.bytes) })
    : i18n.t("history.noRecordings");
  $("recordings-clear").disabled = status.count === 0 && status.key !== "lost" && status.key !== "locked";

  const problems = [];
  if (status.key === "locked") problems.push(i18n.t("history.keyLocked"));
  if (status.key === "lost") problems.push(i18n.t("history.keyLost"));
  if (status.lastError && !["insecure", "locked", "lost"].includes(status.lastError.code)) {
    problems.push(
      status.lastError.code === "too-large"
        ? i18n.t("history.lastTooLarge")
        : status.lastError.code === "over-limit"
          ? i18n.t("history.lastOverLimit")
          : i18n.t("history.lastNotKept", { code: status.lastError.code })
    );
  }
  const line = $("recordings-status");
  line.textContent = problems.join(" ");
  line.hidden = problems.length === 0;
}

$("recordings-clear").addEventListener("click", async () => {
  const question = i18n.t("history.clearRecordingsQuestion");
  if (!(await confirmDialog(question, { confirmLabel: i18n.t("rt.delete"), danger: true }))) return;
  releasePlayer();
  /** @type {IpcReplyOf<"recordings:clear">} */
  let res;
  try {
    res = await earheart.invoke("recordings:clear");
  } catch (err) {
    res = { ok: false, error: i18n.errorText(err) };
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
/**
 * @param {IpcHistoryEntry} item
 * @param {HistoryReport} report
 */
function historyDeleteButton(item, report) {
  const button = document.createElement("button");
  button.className = "delete danger";
  button.textContent = i18n.t("rt.delete");
  button.title = i18n.t("rt.deleteThisTranscription");
  button.addEventListener("click", async () => {
    report("");
    // Its kept recording goes with it (main/ipc/history.js history:delete): say so.
    const question = item.audio ? i18n.t("history.deleteWithRecordingQuestion") : i18n.t("history.deleteQuestion");
    if (!(await confirmDialog(question, { confirmLabel: i18n.t("rt.delete"), danger: true }))) return;
    // Deleted mid-playback: stop and release it before the audio goes.
    if (activePlayer?.id === item.id) releasePlayer();
    historyHeldFocus = historyFocus($("history-list"));
    button.disabled = true;
    /** @type {IpcHistoryChange} */
    let res;
    try {
      res = await earheart.invoke("history:delete", item.id);
    } catch (err) {
      res = { ok: false, error: i18n.errorText(err) };
    }
    if (res?.ok) {
      if (res.audioError) {
        historyNoticeAfterDelete(i18n.t("history.deletedRecordingKept", { error: res.audioError }));
      }
      renderHistory();
      return;
    }
    button.disabled = false;
    // The card stays: so does the focus.
    if (document.activeElement === document.body) button.focus({ preventScroll: true });
    historyHeldFocus = null;
    report(historyEntryDeleteError(res?.error || i18n.t("rt.unknownError")));
  });
  return button;
}

// Typing filters as you go; each keystroke cancels any answer still on its
// way, and the request itself waits for a pause.
/** @type {ReturnType<typeof setTimeout> | null} */
let historySearchTimer = null;
$("history-search").addEventListener("input", (event) => {
  historyQuery = /** @type {HTMLInputElement} */ (event.target).value;
  historyPage = 0;
  historyRequest += 1;
  // clearTimeout(null) is a no-op, as before the first keystroke.
  clearTimeout(historySearchTimer ?? undefined);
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
// Whole sentences per reason, so a translation never splices fragments.
/** @param {string} code */
function historyClearError(code) {
  return code === "EBUSY" ? i18n.t("history.clearFailedBusy", { code }) : i18n.t("history.clearFailed", { code });
}

/** @param {string} code */
function historyEntryDeleteError(code) {
  return code === "EBUSY" ? i18n.t("history.deleteFailedBusy", { code }) : i18n.t("history.deleteFailed", { code });
}

$("history-clear").addEventListener("click", async () => {
  // Unlike a removed model, cleared history is gone for good — gate it the
  // same way model removal already is. Every kept recording goes with it
  // (main/ipc/history.js history:clear), so the question says so.
  const question = i18n.t("history.clearQuestion");
  if (!(await confirmDialog(question, { confirmLabel: i18n.t("rt.delete"), danger: true }))) return;
  const res = await invokeSafe("history:clear");
  // A failed delete left the transcripts on disk: say so, and keep showing
  // them so the user can try again (#287).
  const status = $("history-clear-status");
  // Emptied first, so a second failure in a row is announced again.
  status.textContent = "";
  status.hidden = res?.ok !== false;
  // Shown only for ok: false, which carries the error code.
  if (res.ok === false) status.textContent = historyClearError(res.error);
  else if (res.audioError) {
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

// A language change redraws the cards and the Keep recordings card in it.
i18n.onChange(() => {
  renderHistory();
  renderRecordingsStatus();
});
