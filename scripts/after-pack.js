// electron-builder afterPack hook: the macOS-only half of the Electron fuses.
//
// electronFuses in electron-builder.yml is one set for every platform, but
// RunAsNode can only go on macOS. node-llama-cpp tests a prebuilt binary
// before loading it (always on Linux, for GPU builds on Windows) in a
// child_process.fork of the engine worker, and fork() needs RunAsNode: with
// the fuse off, the cleanup model never loads there. On macOS it never forks,
// and macOS is where the fuse matters most — ELECTRON_RUN_AS_NODE would let
// any local process run code under Earheart's microphone and Automation grants.
//
// Runs before electron-builder flips the shared fuses and signs the app, so
// the signature covers this flip too. release.yml's packaged
// --smoke-test --engine-check proves the cleanup engine still loads.

const MAC_PLATFORMS = new Set(["darwin", "mas"]);

exports.default = async function afterPack(context) {
  if (!MAC_PLATFORMS.has(context.electronPlatformName)) return;
  const fuses = await context.packager.generateFuseConfig({ runAsNode: false });
  await context.packager.addElectronFuses(context, fuses);
};
