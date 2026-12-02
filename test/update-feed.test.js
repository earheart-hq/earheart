// Tests for the update-feed logic behind the in-app updater. Pure module,
// exercised against verbatim copies of the latest*.yml files electron-builder
// publishes with each GitHub release.

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const {
  DEFAULT_FEED_BASE,
  MIN_MACOS,
  macosTooOld,
  feedFileFor,
  parseLatestYml,
  compareVersions,
  assetUrl,
  detectInstallKind,
  resolveFeedBase,
} = require("../main/services/update-feed");

const MAC_YML = `version: 0.12.1
files:
  - url: Earheart-0.12.1-arm64-mac.zip
    sha512: KJ9kKheSxLn+kO3v1p2q4r5s6t7u8v9w0x1y2z3A4B5C6D7E8F9G0H1I2J3K4L5M6N7O8P9Q0R==
    size: 171973146
path: Earheart-0.12.1-arm64-mac.zip
sha512: KJ9kKheSxLn+kO3v1p2q4r5s6t7u8v9w0x1y2z3A4B5C6D7E8F9G0H1I2J3K4L5M6N7O8P9Q0R==
releaseDate: '2026-07-01T10:08:06.116Z'
`;

const WIN_YML = `version: 0.12.1
files:
  - url: Earheart-Setup-0.12.1.exe
    sha512: winsetuphash==
    size: 98765432
path: Earheart-Setup-0.12.1.exe
sha512: winsetuphash==
releaseDate: '2026-07-01T10:08:06.116Z'
`;

const LINUX_YML = `version: 0.12.1
files:
  - url: Earheart-0.12.1.AppImage
    sha512: appimagehash==
    size: 123456789
  - url: earheart_0.12.1_amd64.deb
    sha512: debhash==
    size: 87654321
path: Earheart-0.12.1.AppImage
sha512: appimagehash==
releaseDate: '2026-07-01T10:08:06.116Z'
`;

test("feedFileFor picks the platform feed", () => {
  assert.strictEqual(feedFileFor("darwin", "arm64"), "latest-mac.yml");
  assert.strictEqual(feedFileFor("linux"), "latest-linux.yml");
  assert.strictEqual(feedFileFor("win32"), "latest.yml");
});

test("macOS Intel is unsupported, so it gets no feed", () => {
  // Intel builds stopped after v0.33.9; check() reports this as a failed
  // check instead of fetching another architecture's feed.
  assert.throws(() => feedFileFor("darwin", "x64"), /Unsupported macOS architecture: x64/);
  assert.throws(() => feedFileFor("darwin", "unknown"), /Unsupported/);
});

test("parseLatestYml reads the mac feed", () => {
  const info = parseLatestYml(MAC_YML);
  assert.strictEqual(info.version, "0.12.1");
  assert.strictEqual(info.path, "Earheart-0.12.1-arm64-mac.zip");
  assert.ok(info.sha512.startsWith("KJ9kKheSxLn"));
  assert.strictEqual(info.size, 171973146);
});

test("macOS accepts only the Apple Silicon zip, even if a feed was mispublished", () => {
  const intel = MAC_YML.replaceAll("-arm64-mac.zip", "-mac.zip");
  const info = parseLatestYml(MAC_YML, { platform: "darwin", arch: "arm64" });
  assert.strictEqual(info.size, 171973146);
  assert.throws(() => parseLatestYml(intel, { platform: "darwin", arch: "arm64" }), /incompatible/);
  assert.throws(() => parseLatestYml(MAC_YML.replaceAll(".zip", ".dmg"), {
    platform: "darwin", arch: "arm64",
  }), /incompatible/);
  // A well-formed legacy Intel feed is still refused on Intel.
  for (const feed of [intel, MAC_YML]) {
    assert.throws(() => parseLatestYml(feed, { platform: "darwin", arch: "x64" }), /incompatible with macOS x64/);
  }
});

test("parseLatestYml picks the top-level path, not the second files entry", () => {
  const info = parseLatestYml(LINUX_YML);
  assert.strictEqual(info.path, "Earheart-0.12.1.AppImage");
  assert.strictEqual(info.sha512, "appimagehash==");
  assert.strictEqual(info.size, 123456789);
});

test("parseLatestYml reads the windows feed", () => {
  const info = parseLatestYml(WIN_YML);
  assert.strictEqual(info.path, "Earheart-Setup-0.12.1.exe");
  assert.strictEqual(info.size, 98765432);
});

test("parseLatestYml rejects a feed missing required keys", () => {
  assert.throws(() => parseLatestYml("version: 1.0.0\n"), /missing/);
  assert.throws(() => parseLatestYml(""), /missing/);
  assert.throws(
    () => parseLatestYml("path: a.zip\nsha512: x==\n"),
    /missing/
  );
});

test("parseLatestYml ignores an invalid asset size", () => {
  for (const size of ["not-a-number", "-42", "Infinity"]) {
    const feed = MAC_YML.replace("size: 171973146", `size: ${size}`);
    assert.strictEqual(parseLatestYml(feed).size, 0);
  }
});

test("compareVersions orders releases", () => {
  assert.strictEqual(compareVersions("0.12.1", "0.12.1"), 0);
  assert.strictEqual(compareVersions("0.12.1", "0.13.0"), -1);
  assert.strictEqual(compareVersions("1.0.0", "0.99.9"), 1);
  assert.strictEqual(compareVersions("0.12.1", "0.12.10"), -1);
  assert.strictEqual(compareVersions("v0.12.1", "0.12.1"), 0);
  assert.strictEqual(compareVersions("0.12", "0.12.0"), 0);
  assert.strictEqual(compareVersions("0.13.0-beta.1", "0.13.0"), -1);
  assert.strictEqual(compareVersions("0.13.0", "0.13.0-beta.1"), 1);
  assert.strictEqual(compareVersions("0.13.0-beta.10", "0.13.0-beta.2"), 1);
  assert.strictEqual(
    compareVersions("0.13.0-beta.9007199254740992", "0.13.0-beta.9007199254740993"),
    -1
  );
  assert.strictEqual(
    compareVersions("0.13.0-beta.9007199254740993", "0.13.0-beta.9007199254740992"),
    1
  );
  assert.strictEqual(compareVersions("0.13.0-beta.1", "0.13.0-beta.alpha"), -1);
  assert.strictEqual(compareVersions("0.13.0-beta", "0.13.0-beta.1"), -1);
  assert.strictEqual(compareVersions("0.13.0+linux", "0.13.0+mac"), 0);
  assert.strictEqual(compareVersions("0.13.0-beta.1+linux", "0.13.0-beta.1+mac"), 0);
});

test("assetUrl pins to the release tag by default", () => {
  assert.strictEqual(
    assetUrl(DEFAULT_FEED_BASE, "0.13.0", "Earheart-0.13.0-arm64-mac.zip"),
    "https://github.com/earheart-hq/earheart/releases/download/v0.13.0/Earheart-0.13.0-arm64-mac.zip"
  );
});

test("assetUrl resolves against the feed base when overridden", () => {
  assert.strictEqual(
    assetUrl("http://127.0.0.1:8099/", "0.99.0", "Earheart-0.99.0.AppImage", {
      overridden: true,
    }),
    "http://127.0.0.1:8099/Earheart-0.99.0.AppImage"
  );
  assert.strictEqual(
    assetUrl("file:///tmp/dist", "0.99.0", "Earheart Setup 0.99.0.exe", {
      overridden: true,
    }),
    "file:///tmp/dist/Earheart%20Setup%200.99.0.exe"
  );
});

// #427 audit 05 N1: the asset path comes from the feed. Dot segments survive
// encodeURIComponent and the URL parser resolves them, so a feed path like
// "../../../other/repo/…" would point the download somewhere else on the host.
test("assetUrl refuses a feed path or version that leaves the release download base", () => {
  for (const bad of [
    "../../../other/repo/releases/download/v1/x.exe",
    "../x.exe",
    "./x.exe",
    "a/../../x.exe",
    "/etc/passwd",
    "//evil.example/x.exe",
    "https://evil.example/x.exe",
    "file:///etc/passwd",
    "",
    "a//b.exe",
  ]) {
    assert.throws(() => assetUrl(DEFAULT_FEED_BASE, "0.13.0", bad), /Update feed/, `path ${bad}`);
    assert.throws(
      () => assetUrl("http://127.0.0.1:8099/dist/", "0.13.0", bad, { overridden: true }),
      /Update feed/,
      `overridden path ${bad}`
    );
  }
  for (const version of ["0.13.0/../../../other", "..", "0.13.0/x", "0.13.0?x", "0.13.0#x", ""]) {
    const url = (() => {
      try {
        return assetUrl(DEFAULT_FEED_BASE, version, "x.exe");
      } catch (err) {
        assert.match(err.message, /Update feed/);
        return null;
      }
    })();
    if (url) {
      assert.ok(
        url.startsWith("https://github.com/earheart-hq/earheart/releases/download/v"),
        `${version} -> ${url}`
      );
      assert.ok(url.endsWith("/x.exe") && new URL(url).pathname.split("/").length === 7, `${version} -> ${url}`);
    }
  }
});

test("assetUrl still accepts a release asset in a subfolder of the base", () => {
  assert.strictEqual(
    assetUrl("file:///tmp/dist", "0.99.0", "nested/Earheart.AppImage", { overridden: true }),
    "file:///tmp/dist/nested/Earheart.AppImage"
  );
});

// EARHEART_UPDATE_FEED is a development aid: a packaged build always reads the
// release feed, and a dev build takes only https, loopback http or file URLs.
test("resolveFeedBase ignores the override in packaged builds", () => {
  const env = { EARHEART_UPDATE_FEED: "https://example.com/feed" };
  assert.deepStrictEqual(resolveFeedBase({ env, isPackaged: true }), {
    base: DEFAULT_FEED_BASE,
    overridden: false,
    ignored: "EARHEART_UPDATE_FEED is ignored in packaged builds",
  });
  assert.deepStrictEqual(resolveFeedBase({ env: {}, isPackaged: true }), {
    base: DEFAULT_FEED_BASE,
    overridden: false,
    ignored: null,
  });
});

test("resolveFeedBase accepts https, loopback http and file feeds in dev", () => {
  for (const url of [
    "https://example.com/feed",
    "http://127.0.0.1:8099",
    "http://localhost:8099/feed/",
    "http://[::1]:8099",
    "file:///tmp/feed",
  ]) {
    assert.deepStrictEqual(
      resolveFeedBase({ env: { EARHEART_UPDATE_FEED: url }, isPackaged: false }),
      { base: url, overridden: true, ignored: null },
      url
    );
  }
  assert.deepStrictEqual(resolveFeedBase({ env: {}, isPackaged: false }), {
    base: DEFAULT_FEED_BASE,
    overridden: false,
    ignored: null,
  });
});

test("resolveFeedBase rejects plain http to other hosts and odd schemes", () => {
  for (const url of ["http://example.com/feed", "http://10.0.0.5/feed", "ftp://example.com/", "not a url"]) {
    const got = resolveFeedBase({ env: { EARHEART_UPDATE_FEED: url }, isPackaged: false });
    assert.strictEqual(got.base, DEFAULT_FEED_BASE, url);
    assert.strictEqual(got.overridden, false, url);
    assert.match(got.ignored, /EARHEART_UPDATE_FEED/, url);
  }
});

test("detectInstallKind covers every install shape", () => {
  const base = { isPackaged: true, execPath: "/opt/Earheart/earheart", env: {} };
  assert.strictEqual(detectInstallKind({ ...base, isPackaged: false, platform: "linux" }), "dev");
  assert.strictEqual(
    detectInstallKind({ ...base, platform: "win32", execPath: "C:\\Users\\u\\AppData\\Local\\Programs\\earheart\\Earheart.exe" }),
    "nsis"
  );
  assert.strictEqual(
    detectInstallKind({
      ...base,
      platform: "win32",
      env: { PORTABLE_EXECUTABLE_FILE: "C:\\Downloads\\Earheart 0.12.1.exe" },
    }),
    "win-portable"
  );
  assert.strictEqual(
    detectInstallKind({
      ...base,
      platform: "darwin",
      execPath: "/Applications/Earheart.app/Contents/MacOS/Earheart",
    }),
    "mac-app"
  );
  assert.strictEqual(
    detectInstallKind({
      ...base,
      platform: "darwin",
      execPath:
        "/private/var/folders/ab/xyz/T/AppTranslocation/1234-5678/d/Earheart.app/Contents/MacOS/Earheart",
    }),
    "mac-translocated"
  );
  assert.strictEqual(
    detectInstallKind({
      ...base,
      platform: "linux",
      env: { APPIMAGE: "/home/u/Apps/Earheart.AppImage" },
    }),
    "appimage"
  );
  assert.strictEqual(detectInstallKind({ ...base, platform: "linux" }), "linux-pkg");
});

// Electron 44+ needs macOS 13; the build says so in Info.plist, but the
// updater must not download a build that this Mac then refuses to open.
test("macosTooOld blocks only a Mac older than the minimum", () => {
  assert.strictEqual(macosTooOld({ platform: "darwin", systemVersion: "12.7.4" }), true);
  assert.strictEqual(macosTooOld({ platform: "darwin", systemVersion: "11.0" }), true);
  assert.strictEqual(macosTooOld({ platform: "darwin", systemVersion: "13.0" }), false);
  assert.strictEqual(macosTooOld({ platform: "darwin", systemVersion: "13" }), false);
  assert.strictEqual(macosTooOld({ platform: "darwin", systemVersion: "15.1.1" }), false);
  assert.strictEqual(macosTooOld({ platform: "darwin", systemVersion: "26.0" }), false);
  // Not a Mac, or no version to go on: nothing to block.
  assert.strictEqual(macosTooOld({ platform: "linux", systemVersion: "6.8.0" }), false);
  assert.strictEqual(macosTooOld({ platform: "win32", systemVersion: "10.0.19045" }), false);
  assert.strictEqual(macosTooOld({ platform: "darwin", systemVersion: "" }), false);
});

// MIN_MACOS has no other source at runtime (electron-builder does not write
// it into latest-mac.yml), so it must move with the build's own minimum on
// every Electron major that raises it.
test("MIN_MACOS matches mac.minimumSystemVersion in electron-builder.yml", () => {
  const yml = fs.readFileSync(path.join(__dirname, "..", "electron-builder.yml"), "utf8").replace(/\r\n/g, "\n");
  const mac = yml.match(/^mac:\n((?:[ \t].*\n|\n)*)/m);
  assert.ok(mac, "electron-builder.yml has a mac: block");
  const min = mac[1].match(/^\s+minimumSystemVersion:\s*["']?([\d.]+)["']?\s*$/m);
  assert.ok(min, "mac.minimumSystemVersion is set");
  assert.strictEqual(MIN_MACOS, min[1]);
});
