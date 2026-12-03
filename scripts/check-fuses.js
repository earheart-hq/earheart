#!/usr/bin/env node
// Read the Electron fuses back from a packaged app and fail if any differs
// from what the build config asks for: the shared set in electron-builder.yml
// (electronFuses), plus RunAsNode, which scripts/after-pack.js turns off on
// macOS only and every other platform leaves on. A unit test can only check
// the config text; this checks the binary that ships.
//
//   node scripts/check-fuses.js                     # the dist/ build for this OS
//   node scripts/check-fuses.js --app <path> [--platform linux|darwin|win32]
//
// It runs @electron/fuses' own reader (`electron-fuses read --app <path>`, the
// package electron-builder flips the fuses with) and prints its report.
// release.yml runs it on each OS after packaging.

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");

// "enableCookieEncryption" (electron-builder.yml) → "EnableCookieEncryption"
// (the name @electron/fuses reports).
const fuseName = (key) => key[0].toUpperCase() + key.slice(1);

/**
 * The state each fuse should be in, by the name the reader prints.
 * @param {string} yml electron-builder.yml
 * @param {string} platform process.platform of the build
 * @returns {Record<string, "Enabled" | "Disabled">}
 */
function expectedFuses(yml, platform) {
  const block = yml.replace(/\r\n/g, "\n").match(/^electronFuses:\n((?:[ \t].*\n)+)/m);
  if (!block) throw new Error("electron-builder.yml has no electronFuses: block");
  const expected = {};
  for (const [, key, value] of block[1].matchAll(/^\s+(\w+):\s*(true|false)\s*$/gm)) {
    expected[fuseName(key)] = value === "true" ? "Enabled" : "Disabled";
  }
  if (Object.keys(expected).length === 0) throw new Error("electronFuses: sets no fuses");
  // after-pack.js: off on macOS; elsewhere node-llama-cpp's fork needs it.
  if ("RunAsNode" in expected) throw new Error("RunAsNode belongs to scripts/after-pack.js, not electronFuses:");
  expected.RunAsNode = platform === "darwin" ? "Disabled" : "Enabled";
  return expected;
}

/**
 * The fuse states in `electron-fuses read` output ("  RunAsNode is Disabled").
 * @param {string} output
 * @returns {Record<string, string>}
 */
function parseFuseRead(output) {
  const states = {};
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strips ANSI colour codes
  const plain = output.replace(/\x1b\[[0-9;]*m/g, "");
  // A fuse newer than the reader prints as "undefined is …": not one the
  // config can set, so it isn't checked.
  for (const [, name, state] of plain.matchAll(/^\s*([A-Z]\w*) is (Enabled|Disabled|Inherited|Removed)\s*$/gm)) {
    states[name] = state;
  }
  return states;
}

/**
 * Every expected fuse whose state in the binary differs, as readable lines.
 * @param {Record<string, string>} expected
 * @param {Record<string, string>} actual
 */
function fuseMismatches(expected, actual) {
  return Object.entries(expected)
    .filter(([name, state]) => actual[name] !== state)
    .map(([name, state]) => `${name}: expected ${state}, found ${actual[name] ?? "nothing (not in the report)"}`);
}

/** The packaged app electron-builder writes to dist/ for `platform`. */
function defaultApp(platform, dist = path.join(ROOT, "dist")) {
  if (platform === "linux") return path.join(dist, "linux-unpacked", "earheart");
  if (platform === "win32") return path.join(dist, "win-unpacked", "Earheart.exe");
  if (platform === "darwin") {
    const dir = fs.existsSync(dist) ? fs.readdirSync(dist).find((d) => /^mac(-\w+)?$/.test(d)) : null;
    return path.join(dist, dir || "mac-arm64", "Earheart.app");
  }
  throw new Error(`no packaged app path for ${platform}`);
}

// @electron/fuses comes with electron-builder (app-builder-lib flips the
// fuses with it), so resolve it from there: the same copy that wrote them.
function fusesCli() {
  const builder = path.dirname(require.resolve("app-builder-lib/package.json", { paths: [ROOT] }));
  const pkgPath = require.resolve("@electron/fuses/package.json", { paths: [builder] });
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin["electron-fuses"];
  return path.join(path.dirname(pkgPath), bin);
}

function main(argv) {
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const platform = arg("--platform") || process.platform;
  const app = path.resolve(arg("--app") || defaultApp(platform));
  if (!fs.existsSync(app)) {
    console.error(`check-fuses: no packaged app at ${app} (build one first, e.g. npx electron-builder --dir)`);
    return 1;
  }
  const expected = expectedFuses(fs.readFileSync(path.join(ROOT, "electron-builder.yml"), "utf8"), platform);
  const read = spawnSync(process.execPath, [fusesCli(), "read", "--app", app], {
    encoding: "utf8",
    env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
  });
  process.stdout.write(read.stdout || "");
  process.stderr.write(read.stderr || "");
  if (read.status !== 0) {
    console.error(`check-fuses: electron-fuses read failed (exit ${read.status})`);
    return 1;
  }
  const mismatches = fuseMismatches(expected, parseFuseRead(read.stdout));
  if (mismatches.length) {
    console.error(`check-fuses: the fuses in ${app} differ from electron-builder.yml:`);
    for (const line of mismatches) console.error(`  ${line}`);
    return 1;
  }
  console.log(`check-fuses: all ${Object.keys(expected).length} fuses match (${platform})`);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { expectedFuses, parseFuseRead, fuseMismatches, defaultApp };
