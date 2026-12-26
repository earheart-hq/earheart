// Static examples never touch the microphone or change a preference.
import { $ } from "./dom.js";

let index = 0;
let cleanName = "";
let replayTimer = 0;
export function example() {
  const name = [i18n.t("wizard.prompt"), i18n.t("wizard.email"), i18n.t("wizard.note")][index];
  return {
    name,
    ...[
      {
        off: i18n.t("wizard.codeRaw"),
        verbatim: i18n.t("wizard.codePunctuated"),
        clean: i18n.t("wizard.codeClean"),
        polished: i18n.t("wizard.codePolished"),
      },
      {
        off: i18n.t("wizard.emailRaw"),
        verbatim: i18n.t("wizard.emailPunctuated"),
        clean: i18n.t("wizard.emailClean"),
        polished: i18n.t("wizard.emailPolished"),
      },
      {
        off: i18n.t("wizard.noteRaw"),
        verbatim: i18n.t("wizard.notePunctuated"),
        clean: i18n.t("wizard.noteClean"),
        polished: i18n.t("wizard.notePolished"),
      },
    ][index],
  };
}

/** @param {string} style */
export function sampleText(style) {
  const sample = example();
  switch (style) {
    case "off":
      return sample.off;
    case "verbatim":
      return sample.verbatim;
    case "polished":
      return sample.polished;
    default:
      return sample.clean;
  }
}

/** @param {HTMLElement} target @param {IpcSettings} cfg @param {boolean} practice */
export function instructions(target, cfg, practice) {
  const marker = "{keys}";
  const sentence =
    cfg.activationMode === "double-tap"
      ? i18n.t("wizard.useDouble", { hotkey: marker })
      : practice
        ? i18n.t("wizard.practiceHint", { hotkey: marker })
        : i18n.t("wizard.useShortcut", { hotkey: marker });
  const [before, after] = sentence.split(marker);
  const keys = document.createElement("span");
  keys.className = "keyset";
  for (const part of displayHotkey(cfg.hotkey).split("+")) {
    const key = document.createElement("kbd");
    key.textContent = part;
    keys.append(key);
  }
  target.replaceChildren(before, keys, after);
}

export function stopReplay() {
  clearInterval(replayTimer);
  $("wave").classList.remove("play");
}

/** @param {string} cleanLabel */
export function renderDemo(cleanLabel) {
  cleanName = cleanLabel;
  stopReplay();
  const sample = example();
  $("demo-spoken").textContent = sample.off;
  $("demo-text").textContent = sample.clean;
  $("demo-time").textContent = "0:04";
  $("demo-label").textContent = i18n.t("wizard.exampleLabel", { example: sample.name, style: cleanLabel });
}

export function wireDemo() {
  for (let n = 0; n < 40; n++) {
    const bar = document.createElement("i");
    bar.style.height = `${3 + Math.round(20 * Math.abs(Math.sin(n * 2.7) * Math.sin((n * Math.PI) / 40)))}px`;
    bar.style.animationDelay = `-${(n * 177) % 580}ms`;
    $("wave").append(bar);
  }
  function replay() {
    stopReplay();
    const sample = example();
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return renderDemo(cleanName);
    const words = sample.off.split(" ");
    let tick = 0;
    $("demo-text").textContent = "";
    $("wave").classList.add("play");
    const show = () => {
      $("demo-spoken").textContent = words.slice(0, 1 + Math.floor((words.length * tick) / 16)).join(" ");
      $("demo-time").textContent = `0:0${Math.floor(tick / 4)}`;
      if (tick++ >= 16) renderDemo(cleanName);
    };
    show();
    replayTimer = setInterval(show, 250);
  }
  $("replay").addEventListener("click", replay);
  for (const radio of document.querySelectorAll('input[name="example"]')) {
    radio.addEventListener("change", () => {
      index = Number(/** @type {HTMLInputElement} */ (radio).value);
      renderDemo(cleanName);
    });
  }
}
