// IPC events as main/ipc-guard.js accepts them: from the top frame of a
// registered window of an allowed role, showing that role's own page.
//
// Tests that capture handlers through a fake ipcMain call them with `{}` or a
// bare `{ sender }`. Wrapping the capture with fromAllowedWindow() makes each
// call arrive from a window whose role may use the channel, so the handler
// under test runs as it does for its real window. The guard itself is tested
// in test/ipc-guard.test.js.

const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { registerWindow } = require("../../main/ipc-guard");
const { PAGES, rolesFor } = require("../../main/ipc-roles");

const RENDERER = path.join(__dirname, "..", "..", "renderer");

let nextFrame = 1;
const pageUrl = (role) => pathToFileURL(path.join(RENDERER, PAGES[role])).href;

// A fake webContents for `role` (or `contents`, made into one), registered
// with the guard, with a top frame showing the role's page.
function windowContents(role, contents = {}) {
  if (!contents.mainFrame) {
    contents.mainFrame = { url: pageUrl(role), parent: null, processId: 1, routingId: nextFrame++ };
  }
  registerWindow(contents, role);
  return contents;
}

const defaults = new Map();

// `event` as sent by `role`'s window: its own sender if it names one, or one
// shared fake window per role.
function eventFrom(role, event = {}) {
  let sender = event?.sender;
  if (!sender) {
    if (!defaults.has(role)) defaults.set(role, {});
    sender = defaults.get(role);
  }
  windowContents(role, sender);
  return { ...event, sender, senderFrame: sender.mainFrame };
}

// `fn` (a guarded handler for `channel`), called as if from the first role
// allowed to use the channel.
function fromAllowedWindow(channel, fn) {
  const role = rolesFor("INVOKE", channel)[0] ?? rolesFor("SEND", channel)[0];
  if (!role) throw new Error(`no window may use ${channel}`);
  return (event, ...args) => fn(eventFrom(role, event), ...args);
}

module.exports = { windowContents, eventFrom, fromAllowedWindow, pageUrl };
