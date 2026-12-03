// Shared microphone constraints and error classification for the overlay.

/** @param {string | null} [deviceId] the saved device; none means the default */
function microphoneConstraints(deviceId) {
  return {
    deviceId: deviceId ? { exact: deviceId } : undefined,
    channelCount: 1,
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
  };
}

/** @param {any} error whatever getUserMedia threw (caught, so untyped); read defensively */
function isMissingMicrophone(error) {
  return error?.name === "OverconstrainedError" && error?.constraint === "deviceId";
}

// The window's i18n client, or main's controller under Node (tests).
function microphoneI18n() {
  return typeof i18n !== "undefined" ? i18n : require("../main/i18n");
}

/** @param {any} error whatever getUserMedia threw (caught, so untyped); read defensively */
function microphoneErrorMessage(error) {
  const { t } = microphoneI18n();
  const detail = error?.message || error?.name || t("mic.unknownError");
  return t("mic.unavailable", { detail });
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    microphoneConstraints,
    isMissingMicrophone,
    microphoneErrorMessage,
  };
}
