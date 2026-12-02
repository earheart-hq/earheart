// Decimal labels shared by the wizard and Settings. Unknown is not zero.
const ModelProgress = (() => {
  // The window's i18n client; under node (unit tests) an English translator.
  const progressI18n = () => (typeof i18n !== "undefined" ? i18n : require("./i18n").createTranslator());
  const bytes = (n) =>
    !Number.isFinite(n)
      ? progressI18n().t("download.sizeUnknown")
      : n >= 1e9
        ? `${(Math.max(0, n) / 1e9).toFixed(1)} GB`
        : `${(Math.max(0, n) / 1e6).toFixed(0)} MB`;
  const fraction = ({ received = 0, total }) =>
    Number.isFinite(total) && total > 0 ? Math.max(0, Math.min(1, received / total)) : 0;
  // Figures go in as preformatted strings, so the catalog never regroups them.
  const label = (p) =>
    Number.isFinite(p.total) && p.total > 0
      ? progressI18n().t("download.progress", {
          percent: String(Math.round(fraction(p) * 100)),
          received: bytes(Math.max(0, Math.min(p.received || 0, p.total))),
          total: bytes(p.total),
        })
      : progressI18n().t("download.progressNoTotal", { received: bytes(p.received || 0) });
  return { bytes, fraction, label };
})();
if (typeof module !== "undefined") module.exports = ModelProgress;
