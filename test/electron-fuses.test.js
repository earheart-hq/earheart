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

// scripts/check-fuses.js reads the fuses back from a packaged binary
// (release.yml runs it on each OS after packaging). Its expectations come
// from the same config the build uses.
const checkFuses = require("../scripts/check-fuses");

test("check-fuses expects electron-builder.yml's fuses, and RunAsNode off on macOS only", () => {
  const shared = {
    EnableCookieEncryption: "Enabled",
    EnableNodeOptionsEnvironmentVariable: "Disabled",
    EnableNodeCliInspectArguments: "Disabled",
    EnableEmbeddedAsarIntegrityValidation: "Enabled",
    OnlyLoadAppFromAsar: "Enabled",
    LoadBrowserProcessSpecificV8Snapshot: "Disabled",
    GrantFileProtocolExtraPrivileges: "Enabled",
  };
  assert.deepStrictEqual(checkFuses.expectedFuses(yml, "darwin"), { ...shared, RunAsNode: "Disabled" });
  for (const platform of ["linux", "win32"]) {
    assert.deepStrictEqual(checkFuses.expectedFuses(yml, platform), { ...shared, RunAsNode: "Enabled" });
  }
  assert.throws(() => checkFuses.expectedFuses("appId: x\n", "linux"), /no electronFuses/);
});

test("check-fuses reads electron-fuses' report and names every fuse that differs", () => {
  // The reader's output (@electron/fuses 1.8, colours on), as on a packaged
  // Linux build with RunAsNode left on and an inspect switch wrongly open.
  const report = [
    "Analyzing app: \x1b[36mearheart\x1b[39m",
    "Fuse Version: \x1b[36mv1\x1b[39m",
    "  \x1b[33mRunAsNode\x1b[39m is \x1b[32mEnabled\x1b[39m",
    "  EnableCookieEncryption is Enabled",
    "  EnableNodeCliInspectArguments is Enabled",
    "  OnlyLoadAppFromAsar is Inherited",
    "  undefined is Enabled",
    "",
  ].join("\n");
  const actual = checkFuses.parseFuseRead(report);
  assert.deepStrictEqual(actual, {
    RunAsNode: "Enabled",
    EnableCookieEncryption: "Enabled",
    EnableNodeCliInspectArguments: "Enabled",
    OnlyLoadAppFromAsar: "Inherited",
  });
  assert.deepStrictEqual(
    checkFuses.fuseMismatches(
      {
        RunAsNode: "Disabled",
        EnableCookieEncryption: "Enabled",
        EnableNodeCliInspectArguments: "Disabled",
        OnlyLoadAppFromAsar: "Enabled",
        GrantFileProtocolExtraPrivileges: "Enabled",
      },
      actual
    ),
    [
      "RunAsNode: expected Disabled, found Enabled",
      "EnableNodeCliInspectArguments: expected Disabled, found Enabled",
      "OnlyLoadAppFromAsar: expected Enabled, found Inherited",
      "GrantFileProtocolExtraPrivileges: expected Enabled, found nothing (not in the report)",
    ]
  );
});

test("check-fuses finds the packaged app electron-builder writes for each OS", () => {
  const dist = path.join("x", "dist");
  assert.strictEqual(checkFuses.defaultApp("linux", dist), path.join(dist, "linux-unpacked", "earheart"));
  assert.strictEqual(checkFuses.defaultApp("win32", dist), path.join(dist, "win-unpacked", "Earheart.exe"));
  assert.strictEqual(checkFuses.defaultApp("darwin", dist), path.join(dist, "mac-arm64", "Earheart.app"));
});

test("release.yml reads the fuses back from every platform's packaged app", () => {
  const release = fs.readFileSync(path.join(__dirname, "..", ".github", "workflows", "release.yml"), "utf8");
  for (const app of ["dist/linux-unpacked/earheart", "dist/win-unpacked/Earheart.exe", '"$bundle"']) {
    assert.ok(
      release.includes(`node scripts/check-fuses.js --app ${app}`),
      `release.yml should run check-fuses against ${app}`
    );
  }
});
