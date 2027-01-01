// What the plugin does with Stream Deck's events: run Earheart's CLI flag on a
// key press, and keep every live key's picture in step with what Earheart
// publishes (the record keys' phase, the Models and Usage keys). No socket or
// file system here (plugin.js wires those in), so
// test/streamdeck-controller.test.js drives it with fakes.

const { actionFor, KEY_IMAGES, phaseLook } = require("./actions");
const { renderModels, renderUsage, USAGE_VIEWS } = require("./render");
const { NOT_RUNNING } = require("./status");

// A Usage key held this long opens Settings instead of turning the page.
const HOLD_MS = 500;
// The Models countdown's tick.
const TICK_MS = 1000;

// Sentinel for a key whose title has not been set yet.
const UNSET = Symbol("unset");

/**
 * @typedef {{ event: string, action?: string, context?: string, payload?: any }} Message
 * @typedef {{ executable?: string }} GlobalSettings
 * @typedef {import("./actions").Action} Action
 * @typedef {{ action: Action, view: string, downAt: number | null, painted: string, titled: string | undefined | typeof UNSET }} Key
 */

/** @param {string} svg */
const svgUri = (svg) => `data:image/svg+xml,${encodeURIComponent(svg)}`;

/** @param {unknown} view */
const usageView = (view) => (typeof view === "string" && USAGE_VIEWS.includes(view) ? view : USAGE_VIEWS[0]);

/**
 * @param {{
 *   send: (message: Record<string, unknown>) => void,
 *   resolve: (configured: string | undefined) => ReturnType<typeof import("./launch").resolveExecutable>,
 *   run: (file: string, flag: string) => Promise<void>,
 *   image: (path: string) => string,
 *   log?: (message: string) => void,
 *   now?: () => number,
 *   setInterval?: (fn: () => void, ms: number) => unknown,
 *   clearInterval?: (handle: any) => void,
 * }} deps
 */
function createController({
  send,
  resolve,
  run,
  image,
  log = () => {},
  now = Date.now,
  setInterval: every = setInterval,
  clearInterval: stopEvery = clearInterval,
}) {
  /** @type {Map<string, Key>} context → key, for the keys on screen */
  const keys = new Map();
  /** @type {Set<string>} contexts whose property inspector is currently open */
  const inspectors = new Set();
  /** @type {GlobalSettings} */
  let settings = {};
  let status = NOT_RUNNING;
  /** @type {unknown} */
  let ticker = null;

  /**
   * Send an image, unless the key already shows it.
   * @param {string} context
   * @param {Key} key
   * @param {string} uri
   */
  function setImage(context, key, uri) {
    if (key.painted === uri) return;
    key.painted = uri;
    send({ event: "setImage", context, payload: { image: uri } });
  }

  /**
   * @param {string} context
   * @param {Key} key
   */
  function paint(context, key) {
    const { display } = key.action;
    if (!display) return;
    if (display === "phase") {
      const look = phaseLook(status);
      setImage(context, key, image(KEY_IMAGES[look.image]));
      // No title: the key shows the user's own again. Only send on change.
      if (key.titled !== look.title) {
        key.titled = look.title;
        send({ event: "setTitle", context, payload: look.title === undefined ? {} : { title: look.title } });
      }
    } else if (display === "models") {
      setImage(context, key, svgUri(renderModels(status, now())));
    } else {
      setImage(context, key, svgUri(renderUsage(status, key.view)));
    }
  }

  /**
   * @param {string} context
   * @param {unknown} view
   */
  function updateUsageView(context, view) {
    const key = keys.get(context);
    if (key?.action.display !== "usage") return;
    const next = usageView(view);
    if (next === key.view) return;
    key.view = next;
    paint(context, key);
  }

  // Tick the Models countdown only while one is on screen and counting.
  function syncTicker() {
    const m = status.models;
    const counting =
      status.running &&
      m != null &&
      m.unloadAt != null &&
      m.idleUnloadMinutes > 0 &&
      (m.stt.loaded || m.cleanup.loaded) &&
      [...keys.values()].some((k) => k.action.display === "models");
    if (counting && ticker === null) {
      ticker = every(() => {
        for (const [context, key] of keys) if (key.action.display === "models") paint(context, key);
      }, TICK_MS);
    } else if (!counting && ticker !== null) {
      stopEvery(ticker);
      ticker = null;
    }
  }

  /** @param {string} context */
  function reportToInspector(context) {
    const found = resolve(settings.executable);
    send({
      event: "sendToPropertyInspector",
      context,
      payload: {
        type: "status",
        running: status.running,
        silent: Boolean(status.silent),
        version: status.version,
        executable: found.ok ? found.file : null,
        problem: found.ok ? null : found.reason,
      },
    });
  }

  /**
   * Run the action's flag.
   * @param {string} context
   * @param {Action | undefined} action
   */
  async function press(context, action) {
    if (!action) return;
    const found = resolve(settings.executable);
    if (!found.ok) {
      log(
        found.reason === "missing"
          ? `Earheart is not at the configured path: ${found.file}`
          : "Earheart was not found; set its path in the key's settings"
      );
      send({ event: "showAlert", context });
      return;
    }
    try {
      await run(found.file, action.flag);
    } catch (err) {
      log(`could not run ${found.file} ${action.flag}: ${/** @type {Error} */ (err).message}`);
      send({ event: "showAlert", context });
      return;
    }
    // Live keys answer with their picture or the window they open; the
    // others confirm the press.
    if (!action.display) send({ event: "showOk", context });
  }

  /**
   * The Usage key: a tap turns the page (kept in the key's settings, so it
   * survives a restart); a hold opens Settings → Activity.
   * @param {string} context
   * @param {Key} key
   */
  function releaseUsage(context, key) {
    if (key.downAt === null) return;
    const held = now() - key.downAt >= HOLD_MS;
    key.downAt = null;
    if (held) return press(context, key.action);
    key.view = USAGE_VIEWS[(USAGE_VIEWS.indexOf(key.view) + 1) % USAGE_VIEWS.length];
    send({ event: "setSettings", context, payload: { view: key.view } });
    paint(context, key);
  }

  return {
    /** @param {Message} msg */
    handle(msg) {
      const { event, context, action: uuid } = msg;
      switch (event) {
        case "willAppear": {
          const action = uuid && actionFor(uuid);
          if (!context || !action) return;
          /** @type {Key} */
          const key = {
            action,
            view: usageView(msg.payload?.settings?.view),
            downAt: null,
            painted: "",
            titled: UNSET,
          };
          keys.set(context, key);
          paint(context, key);
          syncTicker();
          return;
        }
        case "willDisappear":
          if (context) {
            keys.delete(context);
            inspectors.delete(context);
          }
          syncTicker();
          return;
        case "didReceiveSettings":
          if (context) updateUsageView(context, msg.payload?.settings?.view);
          return;
        case "keyDown": {
          if (!context || !uuid) return;
          const action = actionFor(uuid);
          const key = keys.get(context);
          if (action?.display === "usage" && key) {
            key.downAt = now();
            return;
          }
          return press(context, action);
        }
        case "keyUp": {
          if (!context) return;
          const key = keys.get(context);
          if (key?.action.display === "usage") return releaseUsage(context, key);
          return;
        }
        case "didReceiveGlobalSettings":
          settings = msg.payload?.settings && typeof msg.payload.settings === "object" ? msg.payload.settings : {};
          for (const ctx of inspectors) reportToInspector(ctx);
          return;
        case "propertyInspectorDidAppear":
          if (context) {
            inspectors.add(context);
            reportToInspector(context);
          }
          return;
        case "propertyInspectorDidDisappear":
          if (context) inspectors.delete(context);
          return;
        case "sendToPlugin":
          // The inspector saved a new path, changed the Usage view, or asks again.
          if (msg.payload?.type === "settings" && msg.payload.settings && typeof msg.payload.settings === "object") {
            settings = msg.payload.settings;
          } else if (msg.payload?.type === "view" && context) {
            updateUsageView(context, msg.payload.view);
            return;
          }
          if (context) reportToInspector(context);
          return;
        default:
      }
    },
    /** @param {import("./status").Status} next */
    setStatus(next) {
      const inspectorChanged =
        next.running !== status.running ||
        Boolean(next.silent) !== Boolean(status.silent) ||
        next.version !== status.version;
      status = next;
      for (const [context, key] of keys) paint(context, key);
      syncTicker();
      if (inspectorChanged) {
        for (const context of inspectors) reportToInspector(context);
      }
    },
    /** Stop the countdown tick: the plugin is closing. */
    dispose() {
      if (ticker !== null) stopEvery(ticker);
      ticker = null;
    },
  };
}

module.exports = { createController, HOLD_MS, TICK_MS };
