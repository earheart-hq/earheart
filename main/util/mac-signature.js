// Check that a downloaded macOS update is Earheart's own build before it is
// swapped in.
//
// The extracted bundle must satisfy a designated requirement pinning both the
// bundle id and Earheart's Apple Developer team (XTZB5CXLUQ): an intact seal
// alone says nothing about who signed it. Every release is Developer ID signed
// and notarized (release.yml refuses to publish one that isn't, and verifies
// the extracted update zip against this same requirement), so anything that
// fails here (unsigned, a broken seal, another signer) is not installed. The
// caller aborts the update and keeps the running app.
//
// Releases were once unsigned, then signed with a self-signed certificate, and
// the updater re-signed ad-hoc any bundle that failed verification so it could
// launch on Apple Silicon. That path is gone. The check runs in the app being
// updated, against the new bundle, so users on those older releases still
// update through their own (old) updater; every build from here on accepts
// only a Developer ID signed successor.

const { execFileAsync } = require("./exec-file");

// The requirement text codesign tests the top-level bundle against. release.yml
// checks each release's update zip with this string as it is in that release,
// but installed apps keep the string they shipped with: changing the appId or
// the team (or tightening this) strands everyone on older versions unless the
// new release still satisfies the old requirement too.
const DESIGNATED_REQUIREMENT =
  'anchor apple generic and identifier "dev.cleanunicorn.earheart" and ' +
  'certificate leaf[subject.OU] = "XTZB5CXLUQ"';

// A deep, strict verify hashes every file in a ~200 MB Electron bundle; give it
// minutes, not execFileAsync's 10 s default, so a slow disk isn't read as a
// bad signature.
const VERIFY_TIMEOUT_MS = 3 * 60 * 1000;

/**
 * Resolve "verified" when `bundle` is sealed and signed by Earheart's
 * Developer ID; reject otherwise with a coded error (UPDATE_SIGNATURE_REFUSED
 * or UPDATE_SIGNATURE_TIMEOUT, translated by main/error-text.js) whose
 * message, codesign's output included, is for the log. Never modifies
 * the bundle.
 * @param {string} bundle
 * @param {{ run?: typeof execFileAsync }} [opts]
 * @returns {Promise<"verified">}
 */
async function verifyMacSignature(bundle, { run = execFileAsync } = {}) {
  try {
    await run(
      "/usr/bin/codesign",
      // "=" marks inline requirement text; without it codesign reads a file.
      ["--verify", "--deep", "--strict", `-R=${DESIGNATED_REQUIREMENT}`, bundle],
      { timeout: VERIFY_TIMEOUT_MS }
    );
  } catch (err) {
    // The message (codesign's output included) is for the log; what the user
    // sees is the coded sentence (main/error-text.js), since codesign names
    // the staging bundle's path and can run to several lines.
    if (/** @type {Error & { killed?: boolean }} */ (err).killed) {
      throw Object.assign(
        new Error(
          "Checking the downloaded update's signature timed out, so it was not installed — try updating again.",
          { cause: err }
        ),
        { code: "UPDATE_SIGNATURE_TIMEOUT" }
      );
    }
    throw Object.assign(
      new Error(
        "The downloaded update isn't signed by Earheart's developer, so it was not installed — " +
          `download it from the releases page instead (codesign: ${/** @type {Error} */ (err).message})`,
        { cause: err }
      ),
      { code: "UPDATE_SIGNATURE_REFUSED" }
    );
  }
  return "verified";
}

module.exports = { verifyMacSignature, DESIGNATED_REQUIREMENT };
