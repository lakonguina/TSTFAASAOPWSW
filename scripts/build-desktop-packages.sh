#!/usr/bin/env bash
# Builds Pure Chromium Linux packages (.deb with systemd daemon/NMH/Enterprise policy + portable .AppImage).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERSION="$(sed -n 's/^version = "\([^"]*\)"/\1/p' "${ROOT_DIR}/desktop/daemon/Cargo.toml" | head -n 1)"
if [ -z "${VERSION}" ]; then
  echo "Error: could not read version from desktop/daemon/Cargo.toml" >&2
  exit 1
fi

OUT_DIR="${ROOT_DIR}/desktop/app/release"
mkdir -p "${OUT_DIR}"
rm -f "${OUT_DIR}/Dorabora_${VERSION}_amd64.deb" "${OUT_DIR}/Dorabora_${VERSION}_amd64.AppImage"

echo "==> Building dorabora_daemon + dorabora_nmh (release v${VERSION})..."
cargo build --release --manifest-path "${ROOT_DIR}/Cargo.toml" -p dorabora_daemon --bins
chmod 0755 "${ROOT_DIR}/target/release/dorabora_daemon" "${ROOT_DIR}/target/release/dorabora_nmh"

echo "==> Building shared Lit UI + Pure Chromium MV3 extension..."
"${ROOT_DIR}/scripts/build-extension.sh"

CHROMIUM_CACHE_DIR="${HOME}/.cache/dorabora/chromium-linux"
CHROMIUM_SRC_DIR="${CHROMIUM_CACHE_DIR}/chrome-linux"
if [ ! -x "${CHROMIUM_SRC_DIR}/chrome" ]; then
  echo "==> Downloading official Pure Chromium Linux_x64 snapshot..."
  mkdir -p "${CHROMIUM_CACHE_DIR}"
  REV="$(curl -fsSL "https://www.googleapis.com/download/storage/v1/b/chromium-browser-snapshots/o/Linux_x64%2FLAST_CHANGE?alt=media")"
  ZIP_PATH="${CHROMIUM_CACHE_DIR}/chrome-linux-${REV}.zip"
  curl -fL --retry 3 \
    "https://www.googleapis.com/download/storage/v1/b/chromium-browser-snapshots/o/Linux_x64%2F${REV}%2Fchrome-linux.zip?alt=media" \
    -o "${ZIP_PATH}"
  rm -rf "${CHROMIUM_SRC_DIR}"
  unzip -q "${ZIP_PATH}" -d "${CHROMIUM_CACHE_DIR}"
  rm -f "${ZIP_PATH}"
fi

WORK_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "${WORK_DIR}"
}
trap cleanup EXIT

populate_opt_dorabora() {
  local opt_dir="$1"
  mkdir -p "${opt_dir}/resources/chromium"
  cp -a "${CHROMIUM_SRC_DIR}" "${opt_dir}/chromium"
  if [ -f "${opt_dir}/chromium/chrome_sandbox" ] && [ ! -e "${opt_dir}/chrome-sandbox" ]; then
    ln -s "chromium/chrome_sandbox" "${opt_dir}/chrome-sandbox"
  fi
  cp -a "${ROOT_DIR}/desktop/extension" "${opt_dir}/resources/extension"
  cp -a "${ROOT_DIR}/desktop/chromium/theme" "${opt_dir}/resources/chromium/theme"
  rm -f "${opt_dir}/resources/chromium/theme/Cached Theme.pak"
  cp -a "${ROOT_DIR}/desktop/chromium/policy" "${opt_dir}/resources/chromium/policy"
  cp -a "${ROOT_DIR}/desktop/chromium/native-messaging" "${opt_dir}/resources/chromium/native-messaging"
  cp -a "${ROOT_DIR}/desktop/packaging/gnome-focus-extension" "${opt_dir}/resources/gnome-focus-extension"
  chmod -R a+rX "${opt_dir}"

  cat > "${opt_dir}/dorabora" <<'LAUNCHER'
#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
CHROME_BIN="${HERE}/chromium/chrome"
EXT_DIR="${HERE}/resources/extension"
THEME_DIR="${HERE}/resources/chromium/theme"
EXT_ID="oclcgaodkiogpemoldgomamcodpjjaap"
PROFILE_DIR="${DORABORA_PROFILE_DIR:-${XDG_CONFIG_HOME:-${HOME}/.config}/dorabora/chromium-profile}"
NMH_BIN="${DORABORA_NMH_BIN:-/usr/bin/dorabora_nmh}"

if [ -u "${HERE}/chromium/chrome_sandbox" ]; then
  export CHROME_DEVEL_SANDBOX="${HERE}/chromium/chrome_sandbox"
fi

export GOOGLE_API_KEY="no"
export GOOGLE_DEFAULT_CLIENT_ID="no"
export GOOGLE_DEFAULT_CLIENT_SECRET="no"

mkdir -p "${PROFILE_DIR}/Default" "${PROFILE_DIR}/NativeMessagingHosts"

if [ -x "${NMH_BIN}" ]; then
  cat > "${PROFILE_DIR}/NativeMessagingHosts/com.dorabora.daemon.json" <<EOF
{
  "name": "com.dorabora.daemon",
  "description": "Dorabora system blocking daemon bridge",
  "path": "${NMH_BIN}",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://${EXT_ID}/"
  ]
}
EOF
fi

if [ -f "${PROFILE_DIR}/Default/Cached Theme.pak" ] && [ "${THEME_DIR}/manifest.json" -nt "${PROFILE_DIR}/Default/Cached Theme.pak" ]; then
  rm -f "${PROFILE_DIR}/Default/Cached Theme.pak"
fi

if command -v python3 >/dev/null 2>&1; then
  python3 - "${PROFILE_DIR}/Default/Preferences" <<'PY'
import json, os, sys
path = sys.argv[1]
data = {}
if os.path.isfile(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        data = {}
ntp_page = data.setdefault("NewTabPage", {})
if isinstance(ntp_page, dict):
    ntp_page["FooterVisible"] = False
ntp_footer = data.setdefault("ntp_footer", {})
if isinstance(ntp_footer, dict):
    settings = ntp_footer.setdefault("settings", {})
    if isinstance(settings, dict):
        settings["extension_attribution"] = False
        settings["management_notice"] = False
with open(path, "w", encoding="utf-8") as f:
    json.dump(data, f)
PY
fi

LOAD_EXT_ARG="${EXT_DIR},${THEME_DIR}"
if [ -f "/etc/chromium/policies/managed/dorabora.json" ] && grep -q "https://dorabora.web.app/extension/updates.xml" "/etc/chromium/policies/managed/dorabora.json" 2>/dev/null; then
  LOAD_EXT_ARG="${THEME_DIR}"
fi

STARTUP_ARGS=("$@")
if [ "${#STARTUP_ARGS[@]}" -eq 0 ]; then
  STARTUP_ARGS=("about:blank")
fi

exec "${CHROME_BIN}" \
  --user-data-dir="${PROFILE_DIR}" \
  --load-extension="${LOAD_EXT_ARG}" \
  --disable-features=NtpFooter,Ntp1PFooterRedesign \
  --no-first-run \
  --no-default-browser-check \
  --ozone-platform-hint=auto \
  --class=dorabora \
  "${STARTUP_ARGS[@]}"
LAUNCHER
  chmod 0755 "${opt_dir}/dorabora"
}

write_desktop_entry() {
  local dest="$1"
  local exec_cmd="$2"
  cat > "${dest}" <<EOF
[Desktop Entry]
Name=Dorabora
GenericName=Web Browser
Comment=Self-commitment Chromium browser and app/domain blocker
Exec=${exec_cmd}
Terminal=false
Type=Application
Icon=dorabora
StartupWMClass=dorabora
StartupNotify=true
Categories=Network;WebBrowser;
Keywords=Web;Browser;Internet;Chromium;Dorabora;
MimeType=x-scheme-handler/http;x-scheme-handler/https;text/html;application/xhtml+xml;
EOF
  chmod 0644 "${dest}"
}

generate_icons() {
  local icons_root="$1"
  python3 - "${ROOT_DIR}/desktop/app/build/icon.png" "${icons_root}" <<'PY'
import os, sys
from PIL import Image

src_path, icons_root = sys.argv[1], sys.argv[2]
img = Image.open(src_path).convert("RGBA")
for size in (48, 128, 256, 512):
    out_dir = os.path.join(icons_root, f"{size}x{size}", "apps")
    os.makedirs(out_dir, exist_ok=True)
    img.resize((size, size), Image.Resampling.LANCZOS).save(
        os.path.join(out_dir, "dorabora.png"),
        format="PNG",
    )
PY
}

echo "==> Staging Debian package Dorabora_${VERSION}_amd64.deb..."
DEB_ROOT="${WORK_DIR}/deb"
mkdir -p \
  "${DEB_ROOT}/DEBIAN" \
  "${DEB_ROOT}/opt/Dorabora" \
  "${DEB_ROOT}/usr/bin" \
  "${DEB_ROOT}/lib/systemd/system" \
  "${DEB_ROOT}/usr/share/applications"

populate_opt_dorabora "${DEB_ROOT}/opt/Dorabora"
install -m 0755 "${ROOT_DIR}/target/release/dorabora_daemon" "${DEB_ROOT}/usr/bin/dorabora_daemon"
install -m 0755 "${ROOT_DIR}/target/release/dorabora_nmh" "${DEB_ROOT}/usr/bin/dorabora_nmh"
install -m 0644 "${ROOT_DIR}/desktop/packaging/dorabora-daemon.service" "${DEB_ROOT}/lib/systemd/system/dorabora-daemon.service"
install -m 0644 "${ROOT_DIR}/desktop/packaging/dorabora-watchdog.service" "${DEB_ROOT}/lib/systemd/system/dorabora-watchdog.service"
install -m 0644 "${ROOT_DIR}/desktop/packaging/dorabora-watchdog.timer" "${DEB_ROOT}/lib/systemd/system/dorabora-watchdog.timer"
write_desktop_entry "${DEB_ROOT}/usr/share/applications/dorabora.desktop" "/usr/bin/dorabora %U"
generate_icons "${DEB_ROOT}/usr/share/icons/hicolor"

INSTALLED_KB="$(du -sk "${DEB_ROOT}" | awk '{print $1}')"
cat > "${DEB_ROOT}/DEBIAN/control" <<EOF
Package: dorabora
Version: ${VERSION}
Section: web
Priority: optional
Architecture: amd64
Installed-Size: ${INSTALLED_KB}
Maintainer: lakonguina <laury.akonguina@icloud.com>
Homepage: https://dorabora.web.app
Depends: libgtk-3-0t64 | libgtk-3-0, libnss3, libasound2t64 | libasound2, libgbm1, libxss1, libatk-bridge2.0-0t64 | libatk-bridge2.0-0, libcups2t64 | libcups2, libdrm2, libxcomposite1, libxdamage1, libxfixes3, libxkbcommon0, libxrandr2, ca-certificates, curl
Description: Self-commitment Chromium browser and app/domain blocker
 Dorabora locks distracting websites, infinite feeds, and addictive apps
 across your computer and phone with an enforced unlock wait timer.
EOF

sed \
  -e 's/${executable}/dorabora/g' \
  -e 's/${sanitizedProductName}/Dorabora/g' \
  "${ROOT_DIR}/desktop/packaging/postinst.sh" > "${DEB_ROOT}/DEBIAN/postinst"
chmod 0755 "${DEB_ROOT}/DEBIAN/postinst"

cp "${ROOT_DIR}/desktop/packaging/prerm.sh" "${DEB_ROOT}/DEBIAN/prerm"
chmod 0755 "${DEB_ROOT}/DEBIAN/prerm"

dpkg-deb --build --root-owner-group "${DEB_ROOT}" "${OUT_DIR}/Dorabora_${VERSION}_amd64.deb"

echo "==> Staging portable AppImage Dorabora_${VERSION}_amd64.AppImage..."
APPDIR="${WORK_DIR}/AppDir"
mkdir -p "${APPDIR}/opt/Dorabora" "${APPDIR}/usr/bin"
populate_opt_dorabora "${APPDIR}/opt/Dorabora"
install -m 0755 "${ROOT_DIR}/target/release/dorabora_daemon" "${APPDIR}/usr/bin/dorabora_daemon"
install -m 0755 "${ROOT_DIR}/target/release/dorabora_nmh" "${APPDIR}/usr/bin/dorabora_nmh"
write_desktop_entry "${APPDIR}/dorabora.desktop" "dorabora %U"
generate_icons "${APPDIR}/usr/share/icons/hicolor"
cp "${APPDIR}/usr/share/icons/hicolor/256x256/apps/dorabora.png" "${APPDIR}/dorabora.png"
ln -s "dorabora.png" "${APPDIR}/.DirIcon"

cat > "${APPDIR}/AppRun" <<'APPRUN'
#!/usr/bin/env bash
set -euo pipefail

APPDIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
export DORABORA_NMH_BIN="${APPDIR}/usr/bin/dorabora_nmh"

if [ ! -S "/run/dorabora/daemon.sock" ]; then
  RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp}"
  LOCAL_SOCK="${RUNTIME_DIR}/dorabora.sock"
  STATE_DIR="${XDG_DATA_HOME:-${HOME}/.local/share}/dorabora"
  mkdir -p "${STATE_DIR}"
  if [ ! -S "${LOCAL_SOCK}" ]; then
    DORABORA_SOCKET_PATH="${LOCAL_SOCK}" \
    DORABORA_STATE_PATH="${STATE_DIR}/state.json" \
      "${APPDIR}/usr/bin/dorabora_daemon" >/dev/null 2>&1 &
    for _ in $(seq 1 30); do
      [ -S "${LOCAL_SOCK}" ] && break
      sleep 0.1
    done
  fi
fi

exec "${APPDIR}/opt/Dorabora/dorabora" "$@"
APPRUN
chmod 0755 "${APPDIR}/AppRun"

TOOLS_DIR="${HOME}/.cache/dorabora/tools"
APPIMAGETOOL="${TOOLS_DIR}/appimagetool-x86_64.AppImage"
if [ ! -x "${APPIMAGETOOL}" ]; then
  echo "==> Downloading official appimagetool..."
  mkdir -p "${TOOLS_DIR}"
  curl -fL --retry 3 \
    "https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-x86_64.AppImage" \
    -o "${APPIMAGETOOL}"
  chmod 0755 "${APPIMAGETOOL}"
fi

ARCH=x86_64 APPIMAGE_EXTRACT_AND_RUN=1 "${APPIMAGETOOL}" "${APPDIR}" "${OUT_DIR}/Dorabora_${VERSION}_amd64.AppImage"
chmod 0755 "${OUT_DIR}/Dorabora_${VERSION}_amd64.AppImage"

echo "Done. Packages written to ${OUT_DIR}:"
ls -lh "${OUT_DIR}/Dorabora_${VERSION}_amd64.deb" "${OUT_DIR}/Dorabora_${VERSION}_amd64.AppImage"
