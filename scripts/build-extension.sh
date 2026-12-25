#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EXT_DIR="${ROOT_DIR}/desktop/extension"
ICONS_SRC_DIR="${ROOT_DIR}/desktop/chromium/icons"

echo "==> Building shared Lit Material 3 UI..."
"${ROOT_DIR}/scripts/build-ui.sh"

echo "==> Syncing UI bundle into desktop/extension/ui..."
rm -rf "${EXT_DIR}/ui"
cp -r "${ROOT_DIR}/ui/dist" "${EXT_DIR}/ui"
# Dedicated New Tab entry point so Chromium's extension-NTP matcher never matches
# Blocking / Activity / Account (`ui/index.html#blocking`).
cp "${EXT_DIR}/ui/index.html" "${EXT_DIR}/ui/newtab.html"

echo "==> Syncing 16x16, 48x48, 128x128 extension icons..."
mkdir -p "${EXT_DIR}/icons"
for size in 16 48 128; do
  cp -f "${ICONS_SRC_DIR}/icon-${size}.png" "${EXT_DIR}/icons/icon-${size}.png"
done

PEM_PATH="${DORABORA_EXTENSION_PEM:-${HOME}/.config/dorabora/extension-signing.pem}"
CRX_OUT_DIR="${HOME}/.cache/dorabora/crx"
CHROME_BIN="${DORABORA_CHROME_BIN:-${HOME}/.cache/dorabora/chromium-linux/chrome-linux/chrome}"
if [ -f "${PEM_PATH}" ] && [ -x "${CHROME_BIN}" ]; then
  echo "==> Packing signed CRX3 + updates.xml for Enterprise force-install..."
  mkdir -p "${CRX_OUT_DIR}"
  STAGE_DIR="$(mktemp -d)"
  cp -r "${EXT_DIR}" "${STAGE_DIR}/dorabora"
  "${CHROME_BIN}" \
    --pack-extension="${STAGE_DIR}/dorabora" \
    --pack-extension-key="${PEM_PATH}" \
    --no-message-box >/dev/null 2>&1 || true
  if [ -f "${STAGE_DIR}/dorabora.crx" ]; then
    mv -f "${STAGE_DIR}/dorabora.crx" "${CRX_OUT_DIR}/dorabora.crx"
    chmod 0644 "${CRX_OUT_DIR}/dorabora.crx"
    EXT_VER="$(python3 -c "import json; print(json.load(open('${EXT_DIR}/manifest.json'))['version'])")"
    cat > "${CRX_OUT_DIR}/updates.xml" <<EOF
<?xml version='1.0' encoding='UTF-8'?>
<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>
  <app appid='oclcgaodkiogpemoldgomamcodpjjaap'>
    <updatecheck codebase='http://127.0.0.1:43821/dorabora.crx' version='${EXT_VER}' />
  </app>
</gupdate>
EOF
  fi
  rm -rf "${STAGE_DIR}"
fi

echo "Done. Pure Chromium MV3 extension ready at ${EXT_DIR}."
