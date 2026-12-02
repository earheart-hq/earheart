// UI language across the real windows (#349), driven from settings-smoke on
// its throwaway profile. The draft Romanian catalog is used, and this proves,
// against the real renderer:
//
// - Settings, the wizard and the correction window all start in the same
//   effective locale and report it on <html lang>;
// - saving a UI language retexts every open window — page text, native title —
//   without a reload, and an unsaved draft in the correction window survives;
// - the choice persists in settings.json and is independent of stt.language;
// - an unsupported saved value falls back to English, readably.

const fs = require("node:fs");
const path = require("node:path");
const { app } = require("electron");
const windows = require("../main/windows");
const { discardAndCloseSettings } = require("./discard-settings");
const settings = require("../main/settings");
const i18n = require("../main/i18n");
const locales = require("../renderer/locales");
const draftRo = require("../renderer/locales/ro.js");
const { waitForLoad } = require("./wait-for-load");

const read = (win, expr) =>
  Promise.race([
    win.webContents.executeJavaScript(expr, true),
    new Promise((_, reject) => setTimeout(() => reject(new Error(`read timed out: ${expr.slice(0, 60)}`)), 8000)),
  ]);
const saved = () => JSON.parse(fs.readFileSync(path.join(app.getPath("userData"), "settings.json"), "utf8"));

// Re-apply the page's current locale (a rev just above main's, so main's next
// change still wins) and list every marked element whose text or translated
// attribute changed: text a script set and does not redraw on a language
// change would be reset to its static default.
const clobberProbe = `(async () => {
  const state = await earheart.invoke("i18n:get");
  const snap = () => [...document.querySelectorAll("[data-i18n], [data-i18n-attr]")].map((el) => {
    const out = { el: el.id || el.dataset.i18n || el.tagName };
    if (el.hasAttribute("data-i18n")) out.text = el.textContent;
    for (const pair of (el.dataset.i18nAttr || "").split(";")) {
      const attr = pair.split(":")[0].trim();
      if (attr) out[attr] = el.getAttribute(attr);
    }
    return JSON.stringify(out);
  });
  const before = snap();
  i18n.apply({ locale: state.locale, rev: state.rev + 0.5 });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const after = snap();
  return before.flatMap((b, i) => (b === after[i] ? [] : [b + " -> " + after[i]]));
})()`;

async function checkI18n({ waitFor, check }) {
  i18n.bind({ settings, systemLanguages: () => ["de-DE"] });
  // Romanian is a draft that is not registered in the app: register it here,
  // in main and in each page, to exercise the real multi-window path.
  locales.ro = draftRo;
  const before = settings.get();
  let correctionWin = null;
  try {
    const settingsWin = windows.openSettings();
    const wizard = windows.openWizard();
    const correction = windows.openCorrection({ text: "a draft" });
    correctionWin = correction;
    const wins = { settings: settingsWin, wizard, correction };
    await Promise.all(Object.values(wins).map((w) => waitForLoad(w.webContents)));
    for (const w of Object.values(wins)) {
      await waitFor(() => read(w, `typeof i18n === "object" && i18n.locale`), "i18n client did not start");
      await read(w, `EarheartLocales.ro = ${JSON.stringify(draftRo)}; window.__marker = "same page"; true`);
    }
    await waitFor(
      () => read(settingsWin, `import("./settings/state.js").then(({ formReady }) => formReady)`),
      "Settings never finished loading"
    );
    for (const [name, w] of Object.entries(wins)) {
      const clobbered = await read(w, clobberProbe);
      check(
        `${name}: a language change keeps the text its scripts set (English)`,
        clobbered.length === 0,
        JSON.stringify(clobbered)
      );
    }
    const langs = await Promise.all(Object.values(wins).map((w) => read(w, `document.documentElement.lang`)));
    check(
      "every window starts in the same effective locale",
      langs.every((l) => l === "en"),
      JSON.stringify(langs)
    );

    const select = await read(
      settingsWin,
      `[...document.querySelectorAll("#ui-language option")].map((o) => o.value + ":" + o.textContent)`
    );
    check(
      "Settings lists System default and each shipped language by its own name",
      select[0].startsWith("system:") && select.some((o) => o === "en:English"),
      JSON.stringify(select)
    );

    await read(
      correction,
      `(() => { const t = document.getElementById("transcript"); t.value = "unsaved draft"; t.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`
    );
    const sttBefore = JSON.stringify(settings.get().stt);
    settings.save({ ...settings.get(), uiLanguage: "ro" });

    await waitFor(
      async () =>
        (await Promise.all(Object.values(wins).map((w) => read(w, `document.documentElement.lang`)))).every(
          (l) => l === "ro"
        ),
      "open windows did not follow the language change"
    );
    const heading = await read(correction, `document.querySelector("h1").textContent`);
    const draft = await read(correction, `document.getElementById("transcript").value`);
    const marker = await Promise.all(Object.values(wins).map((w) => read(w, `window.__marker`)));
    check("saving a language retexts an open window", heading === "Corectează transcrierea", heading);
    check(
      "native window titles follow",
      wizard.getTitle() === "Bine ai venit la Earheart" &&
        correction.getTitle() === "Corectează transcrierea · Earheart",
      `${wizard.getTitle()} / ${correction.getTitle()}`
    );
    check(
      "no window reloaded and the unsaved draft survived",
      marker.every((m) => m === "same page") && draft === "unsaved draft",
      JSON.stringify({ marker, draft })
    );
    for (const [name, w] of Object.entries(wins)) {
      const clobbered = await read(w, clobberProbe);
      check(
        `${name}: a language change keeps the text its scripts set (Romanian)`,
        clobbered.length === 0,
        JSON.stringify(clobbered)
      );
    }
    check(
      "the language persists and dictation settings are untouched",
      saved().uiLanguage === "ro" && JSON.stringify(settings.get().stt) === sttBefore,
      JSON.stringify(saved().uiLanguage)
    );

    // Longer Romanian copy at the minimum window sizes: no sideways page scroll
    // and no button, label or heading whose text is clipped. Text hidden on
    // purpose (.sr-only, or the compact index rail's labels, which use the
    // same clip below 600px and live on as names and tooltips) isn't clipped.
    const clipProbe = `(() => {
      const hidden = (el) => el.classList.contains("sr-only") || getComputedStyle(el).clipPath === "inset(50%)";
      const bad = [...document.querySelectorAll("button, label, h1, h2, .card-title, .tab-label, option")]
        .filter((el) => el.offsetParent !== null && el.scrollWidth > el.clientWidth + 1 &&
          getComputedStyle(el).overflowX !== "visible" && !hidden(el))
        .map((el) => (el.id || el.className || el.tagName) + ":" + el.textContent.trim().slice(0, 30));
      return { pageScroll: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1, bad };
    })()`;
    for (const [name, win, w, h] of [
      ["Settings", settingsWin, 560, 480],
      ["wizard", wizard, 560, 560],
      ["correction", correction, 520, 600],
    ]) {
      win.setContentSize(w, h);
      await new Promise((resolve) => setTimeout(resolve, 150));
      const clip = await read(win, clipProbe);
      check(
        `${name} has no clipped controls or sideways scroll in Romanian at its minimum size`,
        !clip.pageScroll && clip.bad.length === 0,
        JSON.stringify(clip)
      );
      if (name === "Settings") {
        // The compact index rail hides its labels, so each icon carries its
        // label as a tooltip, in the current language; full width has none.
        const rail = await read(win, `[...document.querySelectorAll(".tab")].map((t) => t.title)`);
        const labels = await read(
          win,
          `[...document.querySelectorAll(".tab .tab-label")].map((l) => l.textContent.trim())`
        );
        check(
          "the compact index rail's tooltips are its labels, in Romanian",
          rail.every(Boolean) && JSON.stringify(rail) === JSON.stringify(labels),
          JSON.stringify(rail)
        );
        // Each page name is translated: a page without a Romanian string
        // shows its English name in the Romanian rail.
        const english = ["Dictation", "Microphone & sound", "Models", "Words", "Activity", "System"];
        check(
          "the rail's page names are translated into Romanian",
          labels.every((label, i) => label !== english[i]),
          JSON.stringify(labels)
        );
        win.setContentSize(772, 780);
        await new Promise((resolve) => setTimeout(resolve, 150));
        const wide = await read(
          win,
          `[...document.querySelectorAll(".tab")].filter((t) => t.hasAttribute("title")).length`
        );
        check("the full-width index has no tooltips repeating its visible labels", wide === 0, String(wide));
      }
    }

    // A later window starts in the effective locale, not English.
    windows.closeWizard();
    await waitFor(() => wizard.isDestroyed(), "wizard did not close");
    const again = windows.openWizard();
    await waitForLoad(again.webContents);
    // The page only knows the shipped catalogs, so ask main what it tells a new
    // window: the saved locale, not English.
    const told = await read(again, `earheart.invoke("i18n:get")`);
    check("a window opened later is told the saved locale", told.locale === "ro", JSON.stringify(told));

    // An unsupported stored value reads as the system choice.
    settings.save({ ...settings.get(), uiLanguage: "klingon" });
    check(
      "an unsupported saved language falls back readably",
      settings.get().uiLanguage === "system" && i18n.getLocale() === "en",
      `${settings.get().uiLanguage} / ${i18n.getLocale()}`
    );
  } finally {
    delete locales.ro;
    settings.save({ ...settings.get(), uiLanguage: before.uiLanguage });
    // The draft above marked the correction dirty; closing it would ask.
    windows.setCorrectionDirty(correctionWin?.webContents, false);
    windows.closeWizard();
    windows.closeCorrection();
    discardAndCloseSettings();
  }
}

module.exports = { checkI18n };
