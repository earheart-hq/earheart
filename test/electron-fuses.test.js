// The Electron fuses flipped into packaged builds (#427): the shared set in
// electron-builder.yml, and the macOS-only RunAsNode fuse the afterPack hook
// adds (node-llama-cpp tests its Linux and Windows GPU binaries in a
// child_process.fork, which needs RunAsNode; on macOS it never forks).

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const afterPack = require("../scripts/after-pack");

const yml = fs.readFileSync(path.join(__dirname, "..", "electron-builder.yml"), "utf8").replace(/\r\n/g, "\n");

function fusesBlock() {
  const block = yml.match(/^electronFuses:\n((?:[ \t].*\n)+)/m);
  assert.ok(block, "electron-builder.yml has an electronFuses: block");
  const fuses = {};
  for (const [, key, value] of block[1].matchAll(/^\s+(\w+):\s*(true|false)\s*$/gm)) {
    fuses[key] = value === "true";
  }
  return fuses;
}

test("electron-builder.yml flips the shared fuses and leaves RunAsNode to the hook", () => {
  assert.deepStrictEqual(fusesBlock(), {
    enableCookieEncryption: true,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
    loadBrowserProcessSpecificV8Snapshot: false,
    // file:// pages need it for audioWorklet.addModule("recorder-worklet.js").
    grantFileProtocolExtraPrivileges: true,
  });
  assert.match(yml, /^afterPack: \.\/scripts\/after-pack\.js$/m);
});

function fakeContext(electronPlatformName) {
  const calls = [];
  const context = {
    electronPlatformName,
    packager: {
      async generateFuseConfig(fuses) {
        return { version: "1", generatedFrom: fuses };
      },
      async addElectronFuses(ctx, config) {
        calls.push({ ctx, config });
      },
    },
  };
  return { context, calls };
}

for (const platform of ["darwin", "mas"]) {
  test(`afterPack turns RunAsNode off for ${platform}`, async () => {
    const { context, calls } = fakeContext(platform);
    await afterPack.default(context);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].ctx, context);
    assert.deepStrictEqual(calls[0].config, { version: "1", generatedFrom: { runAsNode: false } });
  });
}

for (const platform of ["linux", "win32"]) {
  test(`afterPack leaves RunAsNode alone for ${platform}`, async () => {
    const { context, calls } = fakeContext(platform);
    await afterPack.default(context);
    assert.deepStrictEqual(calls, []);
  });
}
