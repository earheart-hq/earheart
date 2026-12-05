// The key's settings panel: where Earheart is installed (one path for every
// key, kept in the plugin's global settings) and whether it is running, as the
// plugin reports it (controller.js reportToInspector).

/** @type {WebSocket | null} */
let socket = null;
let context = "";
let action = "";
/** @type {ReturnType<typeof setTimeout> | undefined} */
let saveTimer;

const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));

/** @param {Record<string, unknown>} message */
function send(message) {
  if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function save() {
  const settings = { executable: /** @type {HTMLInputElement} */ ($("executable")).value.trim() };
  send({ event: "setGlobalSettings", context, payload: settings });
  // The plugin updates at once and answers with what it finds at that path.
  send({ event: "sendToPlugin", action, context, payload: { type: "settings", settings } });
}

/**
 * @param {{ running: boolean, silent?: boolean, version: string | null, executable: string | null, problem: string | null }} report
 */
function showStatus(report) {
  $("state").textContent = report.running
    ? `Running${report.version ? ` (version ${report.version})` : ""}`
    : report.silent
      ? "Running an older version: keys work, but update Earheart to see its state and stats on them"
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
  try {
    action = JSON.parse(actionInfo).action || "";
  } catch {
    action = "";
  }
  socket = new WebSocket(`ws://127.0.0.1:${port}`);
  socket.addEventListener("open", () => {
    send({ event: registerEvent, uuid });
    send({ event: "getGlobalSettings", context });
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
      const input = /** @type {HTMLInputElement} */ ($("executable"));
      if (document.activeElement !== input) input.value = msg.payload?.settings?.executable || "";
    } else if (msg?.event === "sendToPropertyInspector" && msg.payload?.type === "status") {
      showStatus(msg.payload);
    }
  });
}

$("executable").addEventListener("input", () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 400);
});

// Stream Deck looks the function up on window.
Object.assign(window, { connectElgatoStreamDeckSocket });
