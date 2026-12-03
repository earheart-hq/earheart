// The windows' i18n client (renderer/i18n-client.js), as a page has it: the
// real script run over the real core and catalogs, in English, without a
// bridge. Page tests hand it to the scripts they run, so what a page shows
// for a failure is worded exactly as the page words it.

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "..", "..", "renderer", "i18n-client.js"), "utf8");

function i18nClient() {
  const root = {
    EarheartI18n: require("../../renderer/i18n"),
    EarheartLocales: require("../../renderer/locales/index.js"),
  };
  vm.runInNewContext(SOURCE, { globalThis: root });
  return root.i18n;
}

// A rejected invoke as Electron delivers it to a page: the handler's raw
// message (here a path and a secret-looking token) wrapped in its own words.
// Nothing of it may reach the page.
const RAW_DETAIL = "ENOENT /home/someone/secret-token-123";
function rejection(channel) {
  return new Error(`Error invoking remote method '${channel}': Error: ${RAW_DETAIL}`);
}
const leaksRaw = (text) => /Error invoking remote method|secret-token-123/.test(String(text ?? ""));

module.exports = { i18nClient, rejection, leaksRaw, RAW_DETAIL };
