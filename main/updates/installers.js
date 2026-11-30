// Platform-specific self-update installers (Windows NSIS, macOS .app swap,
// Linux AppImage replacement) extracted from main/updates.js.

const fs = require("node:fs");
const path = require("node:path");
const childProcess = require("node:child_process");

// Replace the running .app bundle. The swap itself happens in a detached
// shell script after this process exits; the script also strips the
// quarantine attribute so the updated app opens without Gatekeeper's
// "downloaded from the internet" dialog. Releases are Developer ID signed and
// notarized, so a manual download opens after that one confirmation too.
const MAC_SWAP_SCRIPT = `#!/bin/sh
# earheart update swap: $1=pid $2=old-bundle $3=new-bundle
PID="$1"; OLD="$2"; NEW="$3"
i=0
while kill -0 "$PID" 2>/dev/null; do
  i=$((i+1)); [ "$i" -gt 60 ] && echo "timed out waiting for app exit" && exit 1
  sleep 0.5
done
rm -rf "$OLD.update-old"
mv "$OLD" "$OLD.update-old" || exit 1
if mv "$NEW" "$OLD"; then
  rm -rf "$OLD.update-old"
else
  mv "$OLD.update-old" "$OLD"
  echo "swap failed, rolled back" && exit 1
fi
/usr/bin/xattr -dr com.apple.quarantine "$OLD" 2>/dev/null || true
open "$OLD"
`;

// Keep the user's chosen path/filename (launcher shortcuts and the XDG
// autostart entry point at it) and rename over the running file — the
// process keeps its open inode, so this is safe on Linux. Relaunching must
// wait for this process to exit or it would just hit the single-instance
// lock, so a tiny detached script does the waiting.
const LINUX_RELAUNCH_SCRIPT = `#!/bin/sh
# earheart update relaunch: $1=pid $2=appimage
PID="$1"; APP="$2"
i=0
while kill -0 "$PID" 2>/dev/null; do
  i=$((i+1)); [ "$i" -gt 60 ] && exit 1
  sleep 0.5
done
exec "$APP"
`;

function createInstallers({
  app,
  logger,
  ensureMacSignature,
  writeFresh,
  spawn = childProcess.spawn,
  spawnSync = childProcess.spawnSync,
}) {
  // Write `content` to dir/name and run it detached as `sh script <pid> ...args`,
  // logging to userData/update.log, so it can outlive this process.
  function runDetachedScript(dir, name, content, args) {
    const script = path.join(dir, name);
    writeFresh(script, content, 0o755);
    const log = fs.openSync(path.join(app.getPath("userData"), "update.log"), "a");
    spawn("/bin/sh", [script, String(process.pid), ...args], {
      detached: true,
      stdio: ["ignore", log, log],
    }).unref();
    fs.closeSync(log);
  }

  // The same flags electron-updater passes to the NSIS installer: silent
  // upgrade over the existing install, relaunch when done.
  function installWindows(setupExe) {
    spawn(setupExe, ["/S", "--force-run"], { detached: true, stdio: "ignore" }).unref();
    app.quit();
  }

  function installMac(zipPath, expectedVersion) {
    const bundle = path.resolve(process.execPath, "..", "..", "..");
    if (!bundle.endsWith(".app")) {
      throw new Error(`Not running from an app bundle (${bundle})`);
    }
    try {
      fs.accessSync(path.dirname(bundle), fs.constants.W_OK);
    } catch {
      throw new Error(
        `Can't write to ${path.dirname(bundle)} — download the update manually from the releases page`
      );
    }

    const staging = path.join(path.dirname(zipPath), "staging");
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
    const ditto = spawnSync("/usr/bin/ditto", ["-xk", zipPath, staging]);
    if (ditto.status !== 0) {
      throw new Error(`Could not extract the update: ${ditto.stderr || ditto.status}`);
    }
    const newBundle = path.join(staging, path.basename(bundle));
    if (!fs.existsSync(path.join(newBundle, "Contents", "MacOS"))) {
      throw new Error("Update archive did not contain the app bundle");
    }
    const plist = fs.readFileSync(path.join(newBundle, "Contents", "Info.plist"), "utf8");
    const version = plist.match(
      /CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/
    );
    if (!version || version[1] !== expectedVersion) {
      throw new Error(
        `Downloaded app reports version ${version ? version[1] : "unknown"}, expected ${expectedVersion}`
      );
    }

    // Make sure the bundle will actually launch on Apple Silicon (a valid
    // signature is mandatory there) before we commit to swapping it in.
    ensureMacSignature(newBundle, { warn: (msg) => logger.warn(msg) });

    // Our own download carries no quarantine flag (Electron doesn't opt into
    // LSFileQuarantineEnabled), but stripping it here costs nothing.
    spawnSync("/usr/bin/xattr", ["-dr", "com.apple.quarantine", newBundle]);

    runDetachedScript(path.dirname(zipPath), "swap.sh", MAC_SWAP_SCRIPT, [bundle, newBundle]);
    app.quit();
  }

  function installLinux(newAppImage) {
    const target = process.env.APPIMAGE;
    if (!target) throw new Error("APPIMAGE is not set");
    const part = `${target}.update.part`;
    try {
      // Remove, then copy exclusively, so a symlink planted at `part` is
      // replaced instead of written through.
      fs.rmSync(part, { force: true });
      fs.copyFileSync(newAppImage, part, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(part, 0o755);
      fs.renameSync(part, target);
    } catch (err) {
      // Best effort: a cleanup failure (say, a directory at `part`) must not
      // hide the error below.
      try {
        fs.rmSync(part, { force: true });
      } catch {}
      throw new Error(
        `Can't replace ${target} (${err.message}) — download the update manually from the releases page`
      );
    }

    runDetachedScript(path.dirname(newAppImage), "relaunch.sh", LINUX_RELAUNCH_SCRIPT, [target]);
    app.quit();
  }

  return { installWindows, installMac, installLinux, runDetachedScript };
}

module.exports = { createInstallers, MAC_SWAP_SCRIPT, LINUX_RELAUNCH_SCRIPT };
