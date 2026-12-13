// The key's settings panel: where Earheart is installed (one path for every
// key, kept in the plugin's global settings), the Usage key's active view, and
// whether Earheart is running, as the plugin reports it
// (controller.js reportToInspector).

const USAGE_ACTION = "dev.cleanunicorn.earheart.usage";
const USAGE_VIEWS = ["today", "total", "streak", "saved"];

/** @param {unknown} view */
function normalizeView(view) {
  return typeof view === "string" && USAGE_VIEWS.includes(view) ? view : USAGE_VIEWS[0];
}

/** @type {WebSocket | null} */
let socket = null;
let context = "";
let action = "";
let lastSavedPath = "";
/** @type {ReturnType<typeof setTimeout> | undefined} */
let saveTimer;

const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));

/** @param {Record<string, unknown>} message */
function send(message) {
  if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function savePath() {
  clearTimeout(saveTimer);
  saveTimer = undefined;
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  const executable = /** @type {HTMLInputElement} */ ($("executable")).value.trim();
  if (executable === lastSavedPath) return;
  lastSavedPath = executable;
  const settings = { executable };
  send({ event: "setGlobalSettings", context, payload: settings });
  // The plugin updates at once and answers with what it finds at that path.
  send({ event: "sendToPlugin", action, context, payload: { type: "settings", settings } });
}

function saveView() {
  const view = /** @type {HTMLSelectElement} */ ($("view")).value;
  send({ event: "setSettings", context, payload: { view } });
  send({ event: "sendToPlugin", action, context, payload: { type: "view", view } });
}

/**
 * @param {{ running: boolean, silent?: boolean, version: string | null, executable: string | null, problem: string | null }} report
 */
function showStatus(report) {
  const dot = $("dot");
  dot.classList.toggle("ok", Boolean(report.running));
  dot.classList.toggle("warn", !report.running && Boolean(report.silent));
  $("state").textContent = report.running
    ? `Running${report.version ? ` (version ${report.version})` : ""}`
    : report.silent
      ? "Running an older version: update Earheart to see live status and stats"
      : "Not running: a key press starts it";
  const found = $("found");
  found.classList.toggle("problem", !report.executable);
  if (report.executable) found.textContent = `Using ${report.executable}`;
  else if (report.problem === "missing") found.textContent = "Nothing at that path. Check it, or leave it empty.";
  else found.textContent = "Earheart wasn't found in the usual places. Enter the path to the app.";
}

/**
 * Called by Stream Deck once the page has loaded.
 * @param {string} port
 * @param {string} uuid
 * @param {string} registerEvent
 * @param {string} _info
 * @param {string} actionInfo
 */
function connectElgatoStreamDeckSocket(port, uuid, registerEvent, _info, actionInfo) {
  context = uuid;
  /** @type {any} */
  let info = null;
  try {
    info = JSON.parse(actionInfo);
    action = info?.action || "";
  } catch {
    action = "";
  }
  const isUsage = action === USAGE_ACTION;
  $("view-row").hidden = !isUsage;
  if (isUsage) {
    /** @type {HTMLSelectElement} */ ($("view")).value = normalizeView(info?.payload?.settings?.view);
  }

  socket = new WebSocket(`ws://127.0.0.1:${port}`);
  socket.addEventListener("open", () => {
    send({ event: registerEvent, uuid });
    send({ event: "getGlobalSettings", context });
    if (isUsage) send({ event: "getSettings", context });
    send({ event: "sendToPlugin", action, context, payload: { type: "status" } });
  });
  socket.addEventListener("message", (event) => {
    /** @type {any} */
    let msg;
    try {
      msg = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (msg?.event === "didReceiveGlobalSettings") {
      const executable = msg.payload?.settings?.executable || "";
      lastSavedPath = executable;
      const input = /** @type {HTMLInputElement} */ ($("executable"));
      if (document.activeElement !== input) input.value = executable;
    } else if (msg?.event === "didReceiveSettings" && isUsage) {
      /** @type {HTMLSelectElement} */ ($("view")).value = normalizeView(msg.payload?.settings?.view);
    } else if (msg?.event === "sendToPropertyInspector" && msg.payload?.type === "status") {
      showStatus(msg.payload);
    }
  });
}

const executableInput = /** @type {HTMLInputElement} */ ($("executable"));
executableInput.addEventListener("input", () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(savePath, 400);
});
executableInput.addEventListener("change", savePath);
executableInput.addEventListener("blur", savePath);
executableInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") savePath();
});

$("view").addEventListener("change", saveView);

// Stream Deck looks the function up on window.
Object.assign(window, { connectElgatoStreamDeckSocket });
