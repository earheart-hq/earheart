// Settings → Usage (#347): the local usage counts main keeps in usage.json
// (main/usage.js). Counts only — no transcript text ever reaches this page
// through these channels. A classic script loaded before settings.js; the
// enabled switch and typing-speed field are saved by settings.js's collect()
// like any other setting. Text goes in with textContent only, and bar widths
// through the CSSOM (the CSP blocks inline style attributes).

// The window's i18n client; under node (unit tests) an English translator.
function usageI18n() {
  return typeof i18n !== "undefined" ? i18n : require("./i18n").createTranslator();
}

// "2 h 41 min", "12 min", "45 s" — whole units, never "0 h".
/** @param {number} ms */
function usageFormatDuration(ms) {
  const tr = usageI18n();
  const totalSec = Number.isFinite(ms) && ms > 0 ? Math.round(ms / 1000) : 0;
  if (totalSec < 60) return tr.t("usage.seconds", { s: totalSec });
  const totalMin = Math.round(totalSec / 60);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (!h) return tr.t("usage.minutes", { m });
  return m ? tr.t("usage.hoursMinutes", { h, m }) : tr.t("usage.hours", { h });
}

/** @param {number} n */
function usageFormatCount(n) {
  return (Number.isFinite(n) ? Math.round(n) : 0).toLocaleString();
}

// A YYYY-MM-DD day key as a local date (never parsed as UTC midnight).
/** @param {string} key */
function usageDate(key) {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(y, m - 1, d);
}

// The text of every figure in the section, from a summary (main/usage.js
// summarize). Pure, so the unit tests can pin the wording.
/** @param {IpcUsageSummary} summary */
function usageView(summary) {
  const tr = usageI18n();
  const t = summary.totals;
  const longest = summary.streak.longest;
  const current = summary.streak.current;
  return {
    empty: t.takes === 0,
    takes: usageFormatCount(t.takes),
    words: usageFormatCount(t.words),
    speech: usageFormatDuration(t.speechMs),
    wpm: summary.avgWpm === null ? "—" : tr.t("usage.wpm", { wpm: usageFormatCount(summary.avgWpm) }),
    streak:
      longest > current
        ? tr.t("usage.streakWithBest", { count: current, best: usageFormatCount(longest) })
        : tr.t("usage.streak", { count: current }),
    saved:
      summary.timeSavedMs === null ? "—" : tr.t("usage.saved", { duration: usageFormatDuration(summary.timeSavedMs) }),
    baseline: String(summary.typingWpm),
    readOnly:
      summary.readOnly === "newer"
        ? tr.t("usage.readOnlyNewer")
        : summary.readOnly
          ? tr.t("usage.readOnlyUnreadable")
          : "",
    since: summary.since
      ? tr.t("usage.since", {
          date: usageDate(summary.since).toLocaleDateString(tr.locale, {
            year: "numeric",
            month: "short",
            day: "numeric",
          }),
        })
      : "",
  };
}

// What the section says when main couldn't hand over the counts.
/** @param {boolean} hadFigures */
function usageLoadError(hadFigures) {
  return hadFigures ? usageI18n().t("usage.refreshFailed") : usageI18n().t("usage.loadFailed");
}

(function initUsageStats() {
  if (typeof document === "undefined" || typeof earheart === "undefined") return;
  // The cast: the tag behind an id is in the markup, which tsc cannot see;
  // renderer/types/page-ids.d.ts records it (test/renderer-types.test.js).
  /** @type {ById<SettingsPageIds>} */
  const el = (id) => /** @type {any} */ (document.getElementById(id));
  if (!el("usage-card")) return;

  /** @param {IpcUsageSummary["days"]} days */
  function renderDays(days) {
    const list = el("usage-days");
    const most = Math.max(1, ...days.map((d) => d.words));
    const rows = days.map((day) => {
      const li = document.createElement("li");
      li.className = "usage-day";
      const date = document.createElement("span");
      date.className = "usage-day-date";
      date.textContent = usageDate(day.date).toLocaleDateString(i18n.locale, { month: "short", day: "numeric" });
      const track = document.createElement("span");
      track.className = "usage-day-track";
      track.setAttribute("aria-hidden", "true");
      const fill = document.createElement("span");
      fill.className = "usage-day-fill";
      fill.style.width = `${Math.round((day.words / most) * 100)}%`;
      track.append(fill);
      const words = document.createElement("span");
      words.className = "usage-day-words";
      words.textContent = i18n.t("usage.dayWords", { count: Math.round(day.words) });
      li.append(date, track, words);
      return li;
    });
    list.replaceChildren(...rows);
  }

  /** @type {IpcUsageSummary | null} */
  let lastSummary = null;
  /** @param {IpcUsageSummary} summary */
  function render(summary) {
    lastSummary = summary;
    const view = usageView(summary);
    el("usage-empty").hidden = !view.empty;
    el("usage-readonly").hidden = !view.readOnly;
    el("usage-readonly").textContent = view.readOnly;
    el("usage-takes").textContent = view.takes;
    el("usage-words").textContent = view.words;
    el("usage-speech").textContent = view.speech;
    el("usage-wpm").textContent = view.wpm;
    el("usage-streak").textContent = view.streak;
    el("usage-saved").textContent = view.saved;
    el("usage-baseline").textContent = view.baseline;
    el("usage-since").textContent = view.since;
    renderDays(summary.days);
  }

  // The figures start as "—" (markup), never a 0 that would read as a real
  // count. A failed fetch says so: before any summary arrived, that nothing
  // could be loaded; after one, that the figures shown may be out of date.
  let refreshing = 0;
  let loaded = false;
  async function refresh() {
    const ticket = ++refreshing;
    let res;
    try {
      res = await earheart.invoke("usage:get");
    } catch (err) {
      res = { ok: false, error: i18n.errorText(err) };
    }
    if (ticket !== refreshing) return;
    const status = el("usage-load-status");
    status.textContent = ""; // emptied first, so a repeat failure is announced again
    if (!res?.ok || !res.summary) {
      status.hidden = false;
      status.textContent = usageLoadError(loaded);
      return;
    }
    status.hidden = true;
    loaded = true;
    render(res.summary);
  }

  function syncOffHint() {
    el("usage-off-hint").hidden = el("usage-enabled").checked;
  }

  el("usage-enabled").addEventListener("change", syncOffHint);
  el("usage-reset").addEventListener("click", async () => {
    const question = i18n.t("usage.resetQuestion");
    if (!(await confirmDialog(question, { confirmLabel: i18n.t("usage.resetConfirm"), danger: true }))) return;
    const status = el("usage-reset-status");
    status.textContent = ""; // emptied first, so a repeat failure is announced again
    let res;
    try {
      res = await earheart.invoke("usage:reset");
    } catch (err) {
      res = { ok: false, error: i18n.errorText(err) };
    }
    status.hidden = res?.ok !== false;
    if (!status.hidden) status.textContent = i18n.t("usage.resetFailed", { error: res.error });
    refresh();
  });

  // A counted take or a reset; and any saved settings change (a new typing
  // baseline recomputes the estimate, the switch shows what was saved).
  earheart.on("usage:changed", refresh);
  earheart.on("settings:changed", () => {
    refresh();
    syncOffHint();
  });
  // A language change re-renders the figures already on screen.
  i18n.onChange(() => {
    if (lastSummary) render(lastSummary);
  });
  refresh();
})();

// Exported for unit tests only (permission-status.js pattern).
if (typeof module !== "undefined" && module.exports) {
  module.exports = { usageFormatDuration, usageFormatCount, usageView, usageLoadError };
}
