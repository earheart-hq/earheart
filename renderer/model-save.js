// Which built-in models a settings object would use but are not downloaded,
// speech first. Settings holds these at the saved model while they download
// (downloadThenSwitch in settings.js), then switches.
const ModelSave = (() => {
  // The window's i18n client; under node (unit tests) an English translator.
  const saveI18n = () => (typeof i18n !== "undefined" ? i18n : require("./i18n").createTranslator());
  // [kind, modelId] for each built-in engine the settings would run.
  /** @typedef {[kind: "stt" | "cleanup", modelId: string]} ModelUse */
  /** @type {(cfg: IpcSettings) => ModelUse[]} */
  const used = (cfg) => [
    ...(cfg.stt.engine === "builtin" ? [/** @type {ModelUse} */ (["stt", cfg.stt.builtin.model])] : []),
    ...(cfg.cleanup.enabled && cfg.cleanup.engine === "builtin"
      ? [/** @type {ModelUse} */ (["cleanup", cfg.cleanup.builtin.model])]
      : []),
  ];
  /** @type {(cfg: IpcSettings, status: IpcReplyOf<"models:status">) => { kind: "stt" | "cleanup", modelId: string, label: string }[]} */
  const missing = (cfg, status) =>
    used(cfg).flatMap(([kind, modelId]) => {
      const info = status[kind].find((m) => m.id === modelId);
      // Never guess "installed" for a model the main process doesn't list.
      if (!info) {
        const model = modelId || saveI18n().t("models.none");
        // Worded here, so a page shows it as it is (i18n.errorText).
        throw Object.assign(
          new Error(
            kind === "stt"
              ? saveI18n().t("models.unknownStt", { model })
              : saveI18n().t("models.unknownCleanup", { model })
          ),
          { refusal: true }
        );
      }
      return info.installed ? [] : [{ kind, modelId, label: info.label }];
    });
  return { used, missing };
})();
if (typeof module !== "undefined") module.exports = ModelSave;
