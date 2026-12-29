#!/usr/bin/env bash
set -euo pipefail

# Build the Safari Web Extension bundle and generate a macOS / iOS Xcode project
# via Apple's official `safari-web-extension-converter` tool.
#
# Usage:
#   ./scripts/package-safari.sh [output-dir]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
OUT_DIR="${1:-${REPO_ROOT}/safari-app}"
BUNDLE_ID="${VESPER_SAFARI_BUNDLE_ID:-dev.astranero.vesper}"

cd "${REPO_ROOT}"
echo "[vesper] Building Safari Web Extension bundle (apps/extension/dist-safari)..."
npm run build:safari

if ! xcrun --find safari-web-extension-converter >/dev/null 2>&1; then
  echo "[vesper] Built apps/extension/dist-safari successfully."
  echo "[vesper] To wrap it as a native Safari app, install Xcode from the Mac App Store,"
  echo "         run 'sudo xcode-select -s /Applications/Xcode.app/Contents/Developer',"
  echo "         and re-run: ./scripts/package-safari.sh"
  exit 0
fi

echo "[vesper] Generating Safari Xcode project at ${OUT_DIR}..."
xcrun safari-web-extension-converter "${REPO_ROOT}/apps/extension/dist-safari" \
  --project-location "${OUT_DIR}" \
  --app-name "Vesper" \
  --bundle-identifier "${BUNDLE_ID}" \
  --swift \
  --no-open \
  --force

echo "[vesper] Done! Open '${OUT_DIR}/Vesper/Vesper.xcodeproj' in Xcode, press Run,"
echo "         then enable Vesper in Safari -> Settings -> Extensions."
