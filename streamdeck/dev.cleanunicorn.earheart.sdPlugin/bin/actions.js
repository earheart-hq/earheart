// The plugin's actions, each run as an Earheart CLI flag. manifest.json lists
// the same UUIDs; test/streamdeck-plugin.test.js keeps the two, and the flags
// main/main.js answers, in step.
//
// `display` says what the key draws: "phase" swaps between the record images,
// "models" and "usage" are drawn live by render.js, null keeps the manifest
// image.

const PLUGIN_UUID = "dev.cleanunicorn.earheart";

/**
 * @typedef {{
 *   uuid: string,
 *   flag: string,
 *   display: "phase" | "models" | "usage" | null,
 * }} Action
 */

/** @type {readonly Action[]} */
const ACTIONS = Object.freeze([
  // The record key: shows idle / recording / processing.
  { uuid: `${PLUGIN_UUID}.toggle`, flag: "--toggle", display: "phase" },
  // Same as the record hotkey, so double-tap activation applies.
  { uuid: `${PLUGIN_UUID}.tap`, flag: "--tap", display: "phase" },
  { uuid: `${PLUGIN_UUID}.pause`, flag: "--pause", display: null },
  { uuid: `${PLUGIN_UUID}.discard`, flag: "--discard", display: null },
  { uuid: `${PLUGIN_UUID}.retry`, flag: "--retry", display: null },
  { uuid: `${PLUGIN_UUID}.command`, flag: "--command", display: null },
  { uuid: `${PLUGIN_UUID}.correct-last`, flag: "--correct-last", display: null },
  { uuid: `${PLUGIN_UUID}.palette`, flag: "--palette", display: null },
  // Enter in the focused app: send what was just pasted.
  { uuid: `${PLUGIN_UUID}.enter`, flag: "--enter", display: null },
  // Live stats. A press on Models opens Settings → Activity (--stats), where the
  // same numbers are; on Usage a tap shows the next view and a hold opens it.
  { uuid: `${PLUGIN_UUID}.models`, flag: "--stats", display: "models" },
  { uuid: `${PLUGIN_UUID}.usage`, flag: "--stats", display: "usage" },
]);

const BY_UUID = new Map(ACTIONS.map((a) => [a.uuid, a]));

/** @param {string} uuid */
const actionFor = (uuid) => BY_UUID.get(uuid);

// The images a phase key switches between (imgs/<name>.svg). A key has one
// state: setState only toggles between two, and there are three phases.
const KEY_IMAGES = Object.freeze({
  idle: "imgs/keys/idle",
  recording: "imgs/keys/recording",
  processing: "imgs/keys/processing",
});

/** @typedef {keyof typeof KEY_IMAGES} KeyImage */

/**
 * The key's image and title for a status. A title of undefined gives the key
 * back the user's own title.
 * @param {import("./status").Status} status
 * @returns {{ image: KeyImage, title: string | undefined }}
 */
function phaseLook(status) {
  // An Earheart too old to say what it's doing: the plain mark, no "Off".
  if (status.silent) return { image: "idle", title: undefined };
  if (!status.running || !status.phase) return { image: "idle", title: "Off" };
  return { image: status.phase, title: undefined };
}

module.exports = { PLUGIN_UUID, ACTIONS, actionFor, KEY_IMAGES, phaseLook };
