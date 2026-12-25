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
CRX_CACHE_DIR="${HOME}/.cache/dorabora/crx"
CRX_CODEBASE_URL="${DORABORA_CRX_CODEBASE_URL:-https://github.com/lakonguina/dorabora/releases/latest/download/dorabora.crx}"

if [ -f "${PEM_PATH}" ]; then
  echo "==> Packing signed CRX3 + updates.xml for Enterprise force-install..."
  mkdir -p "${CRX_CACHE_DIR}"
  TMP_ZIP="$(mktemp "${TMPDIR:-/tmp}/dorabora-ext-XXXXXX.zip")"
  rm -f "${TMP_ZIP}"
  trap 'rm -f "${TMP_ZIP}"' EXIT

  python3 - "${EXT_DIR}" "${TMP_ZIP}" <<'PY'
import pathlib, sys, zipfile

ext_dir = pathlib.Path(sys.argv[1])
zip_path = pathlib.Path(sys.argv[2])
files = sorted(
    p for p in ext_dir.rglob("*")
    if p.is_file() and not p.name.endswith(".test.mjs") and not p.name.startswith(".")
)
with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    for f in files:
        rel = f.relative_to(ext_dir).as_posix()
        info = zipfile.ZipInfo(rel, date_time=(2026, 1, 1, 0, 0, 0))
        info.compress_type = zipfile.ZIP_DEFLATED
        info.external_attr = 0o644 << 16
        zf.writestr(info, f.read_bytes())
PY

  node - "${PEM_PATH}" "${TMP_ZIP}" "${CRX_CACHE_DIR}/dorabora.crx" <<'JS'
const crypto = require('node:crypto');
const fs = require('node:fs');

const [pemPath, zipPath, crxOutPath] = process.argv.slice(2);
const EXPECTED_EXT_ID = 'oclcgaodkiogpemoldgomamcodpjjaap';

function encodeVarint(n) {
  const out = [];
  let v = n >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return Buffer.from(out);
}

function pbBytes(fieldNum, buf) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);
}

const privKey = crypto.createPrivateKey(fs.readFileSync(pemPath, 'utf8'));
const pubKey = crypto.createPublicKey(privKey);
const spkiDer = pubKey.export({ type: 'spki', format: 'der' });
const crxId = crypto.createHash('sha256').update(spkiDer).digest().subarray(0, 16);
const extId = Array.from(crxId, (b) => 'abcdefghijklmnop'[b >> 4] + 'abcdefghijklmnop'[b & 15]).join('');
if (extId !== EXPECTED_EXT_ID) {
  throw new Error(`CRX3 key mismatch: derived ${extId}, expected ${EXPECTED_EXT_ID}`);
}

const zipBytes = fs.readFileSync(zipPath);
const signedData = pbBytes(1, crxId);
const signedLen = Buffer.alloc(4);
signedLen.writeUInt32LE(signedData.length, 0);
const toSign = Buffer.concat([Buffer.from('CRX3 SignedData\x00', 'utf8'), signedLen, signedData, zipBytes]);
const signature = crypto.sign('RSA-SHA256', toSign, privKey);
if (!crypto.verify('RSA-SHA256', toSign, pubKey, signature)) {
  throw new Error('CRX3 signature self-verification failed');
}

const proof = Buffer.concat([pbBytes(1, spkiDer), pbBytes(2, signature)]);
const header = Buffer.concat([pbBytes(2, proof), pbBytes(10000, signedData)]);
const prefix = Buffer.alloc(12);
prefix.write('Cr24', 0, 'ascii');
prefix.writeUInt32LE(3, 4);
prefix.writeUInt32LE(header.length, 8);

fs.writeFileSync(crxOutPath, Buffer.concat([prefix, header, zipBytes]), { mode: 0o644 });
JS

  rm -f "${TMP_ZIP}"
  EXT_VER="$(node -p "require('${EXT_DIR}/manifest.json').version")"
  cat > "${CRX_CACHE_DIR}/updates.xml" <<EOF
<?xml version='1.0' encoding='UTF-8'?>
<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>
  <app appid='oclcgaodkiogpemoldgomamcodpjjaap'>
    <updatecheck codebase='${CRX_CODEBASE_URL}' version='${EXT_VER}' />
  </app>
</gupdate>
EOF
  chmod 0644 "${CRX_CACHE_DIR}/updates.xml"

  if [ -n "${DORABORA_RELEASE_CRX_DIR:-}" ]; then
    mkdir -p "${DORABORA_RELEASE_CRX_DIR}"
    cp -f "${CRX_CACHE_DIR}/dorabora.crx" "${DORABORA_RELEASE_CRX_DIR}/dorabora.crx"
    cp -f "${CRX_CACHE_DIR}/updates.xml" "${DORABORA_RELEASE_CRX_DIR}/updates.xml"
  fi
elif [ "${DORABORA_REQUIRE_CRX:-0}" = "1" ]; then
  echo "Error: DORABORA_REQUIRE_CRX=1 set, but extension signing key was not found." >&2
  exit 1
fi

echo "Done. Pure Chromium MV3 extension ready at ${EXT_DIR}."
