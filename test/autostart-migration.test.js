// Linux start-on-login entry under the reverse-DNS desktop id (package.json
// desktopName). Earlier releases wrote ~/.config/autostart/earheart.desktop;
// that entry moves to the new name as it is, so a user's "off" (Hidden=true,
// or GNOME Tweaks' X-GNOME-Autostart-enabled=false) stays off, and the two
// names never both launch Earheart at login.

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const autostart = require("../main/autostart");

const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
const ENTRY = autostart.linuxDesktopEntry('"/opt/Earheart.AppImage" --hidden');

// A Linux host with a throwaway XDG_CONFIG_HOME → its autostart dir.
function onLinuxHome(t) {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "linux" });
  const saved = process.env.XDG_CONFIG_HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "earheart-autostart-"));
  process.env.XDG_CONFIG_HOME = home;
  t.after(() => {
    Object.defineProperty(process, "platform", platform);
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const dir = path.join(home, "autostart");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const LEGACY = "earheart.desktop";
const CURRENT = "dev.cleanunicorn.earheart.desktop";
const list = (dir) => fs.readdirSync(dir).sort();

test("the autostart entry is named after package.json's desktopName", () => {
  assert.strictEqual(pkg.desktopName, CURRENT);
  assert.strictEqual(path.basename(autostart.linuxAutostartPath()), pkg.desktopName);
});

for (const [label, text, enabled] of [
  ["an enabled", ENTRY, true],
  ["a Hidden=true", `${ENTRY}Hidden=true\n`, false],
  [
    "a GNOME Tweaks disabled",
    ENTRY.replace("X-GNOME-Autostart-enabled=true", "X-GNOME-Autostart-enabled=false"),
    false,
  ],
]) {
  test(`${label} legacy entry moves to the new name unchanged, and keeps its state`, (t) => {
    const dir = onLinuxHome(t);
    fs.writeFileSync(path.join(dir, LEGACY), text);

    assert.strictEqual(autostart.migrateLinuxEntry(), "renamed");
    assert.deepStrictEqual(list(dir), [CURRENT]);
    assert.strictEqual(fs.readFileSync(path.join(dir, CURRENT), "utf8"), text, "byte for byte");
    assert.strictEqual(autostart.isEnabled(), enabled);
    assert.strictEqual(autostart.migrateLinuxEntry(), "none", "idempotent");
  });
}

test("reading the state migrates a legacy entry first", (t) => {
  const dir = onLinuxHome(t);
  fs.writeFileSync(path.join(dir, LEGACY), `${ENTRY}Hidden=true\n`);
  assert.strictEqual(autostart.isEnabled(), false);
  assert.deepStrictEqual(list(dir), [CURRENT]);
});

test("a legacy entry beside a new one is removed: Earheart never starts twice at login", (t) => {
  const dir = onLinuxHome(t);
  fs.writeFileSync(path.join(dir, LEGACY), ENTRY);
  fs.writeFileSync(path.join(dir, CURRENT), `${ENTRY}Hidden=true\n`);

  assert.strictEqual(autostart.migrateLinuxEntry(), "removed");
  assert.deepStrictEqual(list(dir), [CURRENT]);
  assert.strictEqual(autostart.isEnabled(), false, "the newer entry's state wins");
});

test("turning start-on-login on or off leaves no legacy entry behind", (t) => {
  const dir = onLinuxHome(t);
  fs.writeFileSync(path.join(dir, LEGACY), ENTRY);
  autostart.apply(true);
  assert.deepStrictEqual(list(dir), [CURRENT]);
  assert.strictEqual(autostart.isEnabled(), true);

  fs.writeFileSync(path.join(dir, LEGACY), ENTRY);
  autostart.apply(false);
  assert.deepStrictEqual(list(dir), []);
  assert.strictEqual(autostart.isEnabled(), false);
});

test("a legacy entry that cannot be moved still counts", (t) => {
  const dir = onLinuxHome(t);
  fs.writeFileSync(path.join(dir, LEGACY), ENTRY);
  t.mock.method(fs, "renameSync", () => {
    throw Object.assign(new Error("EACCES"), { code: "EACCES" });
  });
  assert.strictEqual(autostart.migrateLinuxEntry(), "failed");
  assert.strictEqual(autostart.isEnabled(), true, "the old entry still launches, so Settings shows it on");
});

test("no migration outside Linux or without a legacy entry", (t) => {
  const dir = onLinuxHome(t);
  assert.strictEqual(autostart.migrateLinuxEntry(), "none");
  assert.deepStrictEqual(list(dir), []);
  fs.writeFileSync(path.join(dir, LEGACY), ENTRY);
  assert.strictEqual(autostart.migrateLinuxEntry({ platform: "win32" }), "none");
  assert.deepStrictEqual(list(dir), [LEGACY]);
});
