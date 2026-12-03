// What "Lower other audio while recording" can do on this system, said
// plainly, from main's `ducking:status` (main/ducking/controller.js): not
// available (and why), the last failure, advice from the last take, or what
// it did this take. Dictation never depends on it. Shared by Settings and
// the setup wizard.
const DuckingStatus = (() => {
  // The window's i18n client; under node (unit tests) an English translator.
  const duckingI18n = () => (typeof i18n !== "undefined" ? i18n : require("./i18n").createTranslator());
  /** @param {IpcDuckingStatus | null} status */
  function text(status) {
    if (!status) return "";
    const tr = duckingI18n();
    if (status.available === false) return tr.t("ducking.unavailable", { reason: status.reason });
    if (status.lastError) return tr.t("ducking.lastFailed", { error: status.lastError });
    // Advice from the last take (a macOS output switch mid-lowering): a full
    // sentence already, and not a failure.
    if (status.notice) return status.notice;
    if (status.state === "lowered") return tr.t("ducking.lowered");
    if (status.state === "skipped" && status.detail) return tr.t("ducking.skipped", { detail: status.detail });
    if (status.state === "pending" && status.detail) return tr.t("ducking.pending", { detail: status.detail });
    return status.mechanism ? tr.t("ducking.mechanism", { mechanism: status.mechanism }) : "";
  }

  // Ask main and say what it answered; an older main without the handler (or
  // a failed call) says nothing rather than guess.
  /** @param {HTMLElement} element */
  async function show(element) {
    /** @type {IpcDuckingStatus | null} */
    let status = null;
    try {
      status = await earheart.invoke("ducking:status");
    } catch {
      // see above
    }
    element.textContent = text(status);
  }

  return { text, show };
})();
if (typeof module !== "undefined") module.exports = DuckingStatus;
