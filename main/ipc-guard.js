// Every renderer → main IPC handler is registered through guardIpc(ipcMain),
// which checks two things before the handler runs:
//
// 1. The sender. preload.js gives each window only its own channels, but that
//    is the renderer's half: a compromised page, a frame inside one, or a
//    window of another role must get nothing from main either. A request is
//    accepted only from the top frame of a window main created
//    (registerWindow, from main/windows.js), whose role may use the channel
//    (main/ipc-roles.js) and which still shows that role's own page.
// 2. The payload's shape (main/ipc-payloads.js), so malformed input is refused
//    at the boundary instead of throwing deep inside a handler.
//
// A refused invoke is answered `{ ok: false, error }` with a generic error
// (the shape the handlers answer failures in, and main/commands/ipc.js's
// refusals), so it never runs any of the handler; a refused send is dropped.
// Both are logged with the channel and the reason, never the payload or the
// page's query (which can carry History search text).

const path = require("node:path");
const { fileURLToPath } = require("node:url");
const { rolesFor, PAGES } = require("./ipc-roles");
const { validPayload } = require("./ipc-payloads");

const RENDERER = path.join(__dirname, "..", "renderer");
const NOT_ALLOWED = { ok: false, error: "Not available from this window" };
const INVALID = { ok: false, error: "Invalid request" };

// webContents → role, for the windows main created.
/** @type {WeakMap<Electron.WebContents, string>} */
const windowRoles = new WeakMap();

/**
 * @param {Electron.WebContents} contents
 * @param {string} role
 */
function registerWindow(contents, role) {
  if (!Object.hasOwn(PAGES, role)) throw new Error(`unknown window role: ${role}`);
  windowRoles.set(contents, role);
}

/** @param {string} message */
function warn(message) {
  try {
    require("./util/logger").warn(message);
  } catch {
    // Logging must never turn a refusal into a crash.
  }
}

/** @type {(a: string, b: string) => boolean} */
const samePath = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

// Whether `url` is `role`'s own page: a file:// URL of renderer/<page>, with
// any query or fragment (Settings opens on ?section=…).
/**
 * @param {string} url
 * @param {string} role
 */
function isRolePage(url, role) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "file:" || (parsed.host && parsed.host !== "localhost")) return false;
  let file;
  try {
    file = fileURLToPath(parsed);
  } catch {
    return false;
  }
  return samePath(path.normalize(file), path.join(RENDERER, PAGES[role]));
}

// The role of the window that sent `event`, or a reason it has none: the
// sender must be a live window main registered, the frame its top frame, and
// the frame's document that role's page.
/**
 * @param {Electron.IpcMainEvent | Electron.IpcMainInvokeEvent} event
 * @returns {{ role?: string, reason?: string }}
 */
function senderRole(event) {
  const contents = event?.sender;
  if (!contents || typeof contents !== "object") return { reason: "no sender" };
  if (typeof contents.isDestroyed === "function" && contents.isDestroyed()) return { reason: "destroyed sender" };
  const role = windowRoles.get(contents);
  if (!role) return { reason: "unknown window" };
  // Null once the frame has navigated away or been destroyed.
  const frame = event.senderFrame;
  const top = contents.mainFrame;
  if (!frame || !top) return { role, reason: "no frame" };
  if (frame !== top && (frame.processId !== top.processId || frame.routingId !== top.routingId)) {
    return { role, reason: "subframe" };
  }
  if (!isRolePage(frame.url, role)) return { role, reason: "foreign page" };
  return { role };
}

// Why `event` may not use `channel` (a "SEND" or "INVOKE" channel), or null.
/**
 * @param {import("./ipc-roles").ChannelKind} kind
 * @param {string} channel
 * @param {Electron.IpcMainEvent | Electron.IpcMainInvokeEvent} event
 * @param {unknown} payload the page's, unvalidated
 * @returns {string | null}
 */
function refusal(kind, channel, event, payload) {
  const { role, reason } = senderRole(event);
  if (reason) return `${reason}${role ? ` (${role})` : ""}`;
  // No reason: senderRole found the window's role.
  if (!rolesFor(kind, channel).includes(/** @type {string} */ (role))) return `not allowed for ${role}`;
  if (!validPayload(channel, payload)) return `malformed payload from ${role}`;
  return null;
}

// A registration-time check: every guarded channel must be in the role table,
// or it could never be used and its preload entry (if any) is out of sync.
/**
 * @param {import("./ipc-roles").ChannelKind} kind
 * @param {string} channel
 */
function requireKnown(kind, channel) {
  if (!rolesFor(kind, channel).length) {
    throw new Error(`${channel} is not an allowed ${kind} channel for any window (main/ipc-roles.js)`);
  }
}

/** @type {WeakMap<Electron.IpcMain | GuardedIpcMain, GuardedIpcMain>} */
const guarded = new WeakMap();

const GUARD = Symbol("ipc-guard");

// The guarded ipcMain is typed from the IPC contract (types/ipc-contract.d.ts),
// the one the pages' bridge is typed from: a handler receives its channel's
// payload and must answer its channel's reply, so main and the pages cannot
// disagree on a shape unnoticed. The payload is what the page sends; where
// main/ipc-payloads.js has no check for the channel, the handler checks what
// it reads itself. A channel that takes no payload gets `unknown`.

/**
 * @template E
 * @typedef {"payload" extends keyof E ? E["payload" & keyof E] : unknown} HandlerPayload
 */

/**
 * What a handler may answer: its channel's reply, or anything for a channel
 * that answers nothing (the page ignores it).
 *
 * @template {IpcInvokeChannel} C
 * @typedef {"reply" extends keyof IpcInvokeContract[C] ? IpcReplyOf<C> | Promise<IpcReplyOf<C>> : unknown} HandlerReply
 */

// Each channel's handler type, as a map: indexed by the channel a call names,
// it is one concrete function type, so a destructured payload's default
// (`{ dismiss } = {}`) checks against the real payload, not a generic one.

/**
 * @typedef {{ [C in IpcInvokeChannel]: (event: Electron.IpcMainInvokeEvent,
 *   payload: HandlerPayload<IpcInvokeContract[C]>) => HandlerReply<C> }} InvokeHandlers
 */

/**
 * @typedef {{ [C in IpcSendChannel]: (event: Electron.IpcMainEvent,
 *   payload: HandlerPayload<IpcSendContract[C]>) => void }} SendHandlers
 */

/**
 * @typedef {object} GuardedIpcMain
 * @property {<C extends IpcInvokeChannel>(channel: C, fn: InvokeHandlers[C]) => void} handle
 * @property {<C extends IpcSendChannel>(channel: C, fn: SendHandlers[C]) => void} on
 * @property {(channel: string) => void} removeHandler
 */

/**
 * main/ipc.js `wrap`: a handler whose throws become `{ ok: false, error }`
 * answers, so its channel's reply must allow that failure.
 *
 * @typedef {<A extends unknown[], R>(fn: (...args: A) => R | Promise<R>, describe?: (err: unknown) => string)
 *   => (...args: A) => Promise<R | IpcFailure>} IpcWrap
 */

/**
 * What main/ipc.js hands the handler modules under main/ipc/. Typed: `wrap`
 * and the windows' senders, which every wrapped reply and every push goes
 * through, and the modules whose results a handler answers with as is. The
 * rest stays unchecked.
 *
 * @typedef {{
 *   ipcMain: Electron.IpcMain | GuardedIpcMain,
 *   app: Electron.App,
 *   shell: Electron.Shell,
 *   dialog: Electron.Dialog,
 *   BrowserWindow: typeof Electron.BrowserWindow,
 *   CLEANUP_STYLES: typeof import("./cleanup-styles").STYLES,
 *   FORMATTING_STYLES: typeof import("./formatting-profiles").FORMATTING_STYLES,
 *   wrap: IpcWrap,
 *   windows: typeof import("./windows"),
 *   route: typeof import("./services/route"),
 *   engines: typeof import("./engines"),
 *   history: typeof import("./history"),
 *   recordings: typeof import("./recordings"),
 *   updates: typeof import("./updates"),
 *   settings: typeof import("./settings"),
 *   i18n: typeof import("./i18n"),
 *   [dep: string]: any,
 * }} IpcDeps
 */

/**
 * `ipcMain` with handle() and on() that check the sender and payload first.
 * Idempotent: guarding a guarded ipcMain returns it unchanged.
 *
 * @param {Electron.IpcMain | GuardedIpcMain} ipcMain
 * @returns {GuardedIpcMain}
 */
function guardIpc(ipcMain) {
  if (/** @type {{ [GUARD]?: boolean }} */ (ipcMain)?.[GUARD]) return /** @type {GuardedIpcMain} */ (ipcMain);
  if (guarded.has(ipcMain)) return /** @type {GuardedIpcMain} */ (guarded.get(ipcMain));
  const facade = {
    [GUARD]: true,
    /**
     * @param {IpcInvokeChannel} channel
     * @param {(event: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown} fn
     */
    handle(channel, fn) {
      requireKnown("INVOKE", channel);
      return /** @type {Electron.IpcMain} */ (ipcMain).handle(channel, (event, ...args) => {
        const why = refusal("INVOKE", channel, event, args[0]);
        if (why) {
          warn(`ipc: refused ${channel}: ${why}`);
          return { ...(why.startsWith("malformed") ? INVALID : NOT_ALLOWED) };
        }
        return fn(event, ...args);
      });
    },
    /**
     * @param {IpcSendChannel} channel
     * @param {(event: Electron.IpcMainEvent, ...args: any[]) => void} fn
     */
    on(channel, fn) {
      requireKnown("SEND", channel);
      return /** @type {Electron.IpcMain} */ (ipcMain).on(channel, (event, ...args) => {
        const why = refusal("SEND", channel, event, args[0]);
        if (why) {
          warn(`ipc: dropped ${channel}: ${why}`);
          return;
        }
        fn(event, ...args);
      });
    },
    /** @param {string} channel */
    removeHandler: (channel) => /** @type {Electron.IpcMain} */ (ipcMain).removeHandler?.(channel),
  };
  guarded.set(ipcMain, facade);
  return facade;
}

module.exports = { guardIpc, registerWindow, senderRole, isRolePage, NOT_ALLOWED, INVALID };
