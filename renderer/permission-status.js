// What the settings window says after "Fix auto-paste permission" runs, for
// every result fixPastePermissions (main/output/deliver.js) can return. Kept
// pure and separate so each combination is unit-tested; loaded as a classic
// script before settings.js.

// The window's i18n client; under node (unit tests) an English translator.
function permissionI18n() {
  return typeof i18n !== "undefined" ? i18n : require("./i18n").createTranslator();
}

/** @param {IpcPastePermissions} result */
function permissionFixStatus(result) {
  const tr = permissionI18n();
  if (result.granted) {
    return { text: tr.t("permission.bothOn"), cls: "status ok" };
  }
  const automation = result.pane === "automation";
  if (!result.opened) {
    // A stale Accessibility entry looks on; only removing it rewrites it.
    return {
      text: automation
        ? tr.t("permission.openFailedAutomation")
        : result.reset
          ? tr.t("permission.openFailedAccessibility")
          : tr.t("permission.openFailedAccessibilityStale"),
      cls: "status err",
    };
  }
  if (!automation) {
    // The Accessibility pane lists apps with +/−. A grant an update left behind
    // stays listed and on; if the reset couldn't clear it, only removing and
    // re-adding the entry rewrites it.
    return {
      text: result.reset ? tr.t("permission.openedAccessibility") : tr.t("permission.openedAccessibilityStale"),
      cls: "status",
    };
  }
  // The Automation pane has no +/−: an app appears only once it has asked, with
  // a toggle per app it may control.
  if (result.automation === "pending") {
    return { text: tr.t("permission.automationPending"), cls: "status" };
  }
  if (result.automation === "denied") {
    return { text: tr.t("permission.automationDenied"), cls: "status" };
  }
  return { text: tr.t("permission.automationUnchecked"), cls: "status err" };
}

// What to show when the settings window regains focus after a Fix, from the
// passive check (no reset, no pane opened). null leaves the status alone: the
// user hasn't flipped the Accessibility toggle yet, so the Fix instruction
// still stands. Once Accessibility is on, Automation may be the next blocker —
// the Fix flow reset it alongside — so point at that instead of the toggle the
// user just fixed.
/** @param {IpcPastePermissions} check */
function permissionCheckStatus(check) {
  const tr = permissionI18n();
  if (check.granted) return { text: tr.t("permission.on"), cls: "status ok" };
  if (!check.accessibility) return null;
  if (check.automation === "pending") {
    return { text: tr.t("permission.checkPending"), cls: "status" };
  }
  if (check.automation === "denied") {
    return { text: tr.t("permission.checkDenied"), cls: "status" };
  }
  return { text: tr.t("permission.checkUnchecked"), cls: "status err" };
}

// Exported for unit tests only (hotkey-capture.js pattern).
if (typeof module !== "undefined" && module.exports) {
  module.exports = { permissionFixStatus, permissionCheckStatus };
}
