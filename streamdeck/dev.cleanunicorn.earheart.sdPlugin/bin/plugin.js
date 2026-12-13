// Entry point (manifest CodePath). Stream Deck starts this with
// `-port <n> -pluginUUID <id> -registerEvent <name> -info <json>`; the plugin
// connects to Stream Deck's WebSocket on localhost, registers, and hands every
// event to the controller. No npm dependencies: Node 24's global WebSocket
// speaks the protocol.

const fs = require("node:fs");
const path = require("node:path");
const { createController } = require("./controller");
const { resolveExecutable, run } = require("./launch");
const { dataDirs, follow, earheartProcessRunning } = require("./status");

const ROOT = path.join(__dirname, "..");

/**
 * @param {string[]} argv
 * @returns {Record<string, string>}
 */
function parseArgs(argv) {
  /** @type {Record<string, string>} */
  const out = {};
  for (let i = 0; i < argv.length - 1; i++) {
    if (argv[i].startsWith("-")) out[argv[i].replace(/^-+/, "")] = argv[++i];
  }
  return out;
}

/** @type {Map<string, string>} */
const images = new Map();
/**
 * A key image as a data URI, read once.
 * @param {string} name plugin-relative, without extension
 */
function image(name) {
  let uri = images.get(name);
  if (!uri) {
    // The form Elgato's keys guide shows for SVG: URL-encoded, not base64.
    const svg = fs.readFileSync(path.join(ROOT, `${name}.svg`), "utf8");
    uri = `data:image/svg+xml,${encodeURIComponent(svg)}`;
    images.set(name, uri);
  }
  return uri;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const { port, pluginUUID, registerEvent } = args;
  if (!port || !pluginUUID || !registerEvent) {
    console.error("Started outside Stream Deck: expected -port, -pluginUUID and -registerEvent");
    process.exit(1);
  }
  const socket = new WebSocket(`ws://127.0.0.1:${port}`);
  /** @param {Record<string, unknown>} message */
  const send = (message) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  };
  const log = (/** @type {string} */ message) => send({ event: "logMessage", payload: { message } });
  const controller = createController({
    send,
    resolve: (configured) => resolveExecutable(configured),
    run: (file, flag) => run(file, flag),
    image,
    log,
  });
  /** @type {ReturnType<typeof follow> | null} */
  let follower = null;

  socket.addEventListener("open", () => {
    send({ event: registerEvent, uuid: pluginUUID });
    send({ event: "getGlobalSettings", context: pluginUUID });
    follower = follow({
      dirs: dataDirs(),
      onChange: (status) => controller.setStatus(status),
      probe: () => earheartProcessRunning(),
    });
  });
  socket.addEventListener("message", (event) => {
    /** @type {any} */
    let msg;
    try {
      msg = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (!msg || typeof msg.event !== "string") return;
    // A key press runs the CLI; an error there is logged, never thrown here.
    Promise.resolve(controller.handle(msg)).catch((err) => log(`event ${msg.event} failed: ${err.message}`));
  });
  socket.addEventListener("error", (event) => {
    console.error("Stream Deck WebSocket error:", /** @type {any} */ (event).message || event);
  });
  // Stream Deck closed the connection: it is quitting or restarting the plugin.
  socket.addEventListener("close", () => {
    follower?.close();
    controller.dispose();
    process.exit(0);
  });
}

if (require.main === module) main();

module.exports = { parseArgs, image };
