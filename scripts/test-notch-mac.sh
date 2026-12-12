#!/bin/bash
# Run with bash scripts/test-notch-mac.sh on a Mac with a camera cutout.
set -euo pipefail
cd "$(dirname "$0")/.."

fail() { echo "$*" >&2; exit 1; }
[[ "$(uname -s)" == Darwin ]] || fail "Run this on an Apple Silicon Mac."
version="$(/usr/bin/sw_vers -productVersion)"
[[ "${version%%.*}" -ge 13 ]] || fail "Use macOS 13 or later."
command -v node >/dev/null && command -v npm >/dev/null || fail "Install Node.js for Apple Silicon with npm, then try again."
node -e 'const [major, minor] = process.versions.node.split(".").map(Number)
process.exit(process.arch === "arm64" && (major > 22 || major === 22 && minor >= 12) ? 0 : 1)' ||
  fail "Use native arm64 Node.js 22.12 or later in a Terminal running without Rosetta."

echo "Installing locked dependencies and Electron for Apple Silicon…"
npm ci --include=dev --include=optional --no-audit --no-fund
./node_modules/.bin/install-electron

echo "Previewing the overlay on your main display for 12 seconds with simulated audio and text."
./node_modules/.bin/electron scripts/preview-notch.js
if [[ "${1:-}" == "--preview" ]]; then exit 0; fi

echo "Checking overlay behavior and the AppKit display probe…"
node --test --test-timeout=30000 test/windows.test.js test/overlay-contract.test.js
./node_modules/.bin/electron scripts/overlay-smoke.js

echo "Building a local test app with its own name, bundle ID and profile…"
# Use the repo's local build path without release certificates or publishing.
unset CSC_LINK CSC_NAME CSC_KEY_PASSWORD
./node_modules/.bin/electron-builder --mac dir --arm64 --publish never \
  --config.electronFuses.resetAdHocDarwinSignature=true \
  --config.mac.identity=null --config.appId=dev.cleanunicorn.earheart.notchtest \
  --config.productName=EarheartNotch --config.extraMetadata.productName=EarheartNotch
bundle="$PWD/dist/mac-arm64/EarheartNotch.app"
node scripts/check-fuses.js --app "$bundle"
"$bundle/Contents/MacOS/EarheartNotch" --smoke-test --engine-check

echo "Opening $bundle"
echo "Complete setup and allow microphone access. In a blank note press Command-Shift-Space to start and again to finish."
echo "If you moved the overlay away, drag it to the top center to dock it again."
/usr/bin/open "$bundle"
