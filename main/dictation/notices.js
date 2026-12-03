// The system notifications a dictation raises. Each notifier catches its own
// failures — these run on the fallback paths and must never cost the user's
// words.

const { Notification } = require("electron");
const windows = require("../windows");
const logger = require("../util/logger");
const { createNotifier, BODY_MAX } = require("../setup-notices");

function createNotices() {
  // Shows the "model not downloaded" notice; its click opens Settings.
  const setup = createNotifier({
    Notification,
    openSettings: () => windows.openSettings(),
    logger,
  });
  // Commands guidance must never bring a focusable window forward, including
  // when the notification service is unavailable or a stale notice is clicked.
  const commands = createNotifier({
    Notification,
    openSettings: () => {},
    logger,
    settingsWhenUnsupported: false,
  });
  // Notices about a dictation that went wrong; the fix lives in Settings (the
  // service, its key, the paste tool), so clicking one opens it. Without a
  // notification service they open nothing: the overlay has already said what
  // happened, and a window popping up on every failed cleanup would be worse.
  const failure = createNotifier({
    Notification,
    openSettings: () => windows.openSettings(),
    logger,
    settingsWhenUnsupported: false,
  });

  // Bodies are clipped to the shared limit, so a long native error can't push
  // the rest of the notice out of view.
  /** @param {{ title: string, body?: string }} notice */
  function notify({ title, body }) {
    failure.show({ title, body: String(body).slice(0, BODY_MAX) });
  }

  return { setup, commands, notify };
}

module.exports = { createNotices };
