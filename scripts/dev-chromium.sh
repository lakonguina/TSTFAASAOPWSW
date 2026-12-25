#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EXT_DIR="${ROOT_DIR}/desktop/extension"
THEME_DIR="${ROOT_DIR}/desktop/chromium/theme"
EXT_ID="oclcgaodkiogpemoldgomamcodpjjaap"
CRX_DIR="${HOME}/.cache/dorabora/crx"
CRX_PORT="43821"
DEV_DIR="${HOME}/.cache/dorabora/chromium-dev"
SOCK_PATH="/tmp/dorabora-chromium-dev.sock"
STATE_PATH="${DEV_DIR}/dev-state.json"
PROFILE_DIR="${DEV_DIR}/profile"
NMH_WRAPPER="${DEV_DIR}/dorabora_nmh_dev.sh"

mkdir -p "${DEV_DIR}" "${PROFILE_DIR}"

echo "==> Building dorabora_daemon + dorabora_nmh (Rust)..."
cargo build --manifest-path "${ROOT_DIR}/Cargo.toml" -p dorabora_daemon --bins

echo "==> Building MV3 Chrome extension + shared UI + zero-eval cosmetics..."
"${ROOT_DIR}/scripts/build-extension.sh"

# Locate or auto-download official Google Chromium Linux_x64 snapshot:
# - Zero "Chrome for Testing" yellow banner
# - 100% native `--load-extension` support (unlike branded Chrome Stable 137+)
# - 0s C++ build, cached once in ~/.cache/dorabora/chromium-linux
CHROMIUM_CACHE_DIR="${HOME}/.cache/dorabora/chromium-linux"
CHROMIUM_CACHE_BIN="${CHROMIUM_CACHE_DIR}/chrome-linux/chrome"
CHROME_BIN="${DORABORA_CHROME_BIN:-}"

if [ -z "${CHROME_BIN}" ]; then
  if [ -x "${CHROMIUM_CACHE_BIN}" ]; then
    CHROME_BIN="${CHROMIUM_CACHE_BIN}"
  elif [ -x "/opt/dorabora/chromium/chrome" ]; then
    CHROME_BIN="/opt/dorabora/chromium/chrome"
  elif command -v chromium >/dev/null 2>&1; then
    CHROME_BIN="$(command -v chromium)"
  elif command -v chromium-browser >/dev/null 2>&1; then
    CHROME_BIN="$(command -v chromium-browser)"
  else
    echo "==> Downloading official pure Chromium Linux_x64 (cached once, zero banner)..."
    mkdir -p "${CHROMIUM_CACHE_DIR}"
    REV="$(curl -fsSL "https://www.googleapis.com/download/storage/v1/b/chromium-browser-snapshots/o/Linux_x64%2FLAST_CHANGE?alt=media")"
    ZIP_PATH="${CHROMIUM_CACHE_DIR}/chrome-linux-${REV}.zip"
    curl -fL --progress-bar \
      "https://www.googleapis.com/download/storage/v1/b/chromium-browser-snapshots/o/Linux_x64%2F${REV}%2Fchrome-linux.zip?alt=media" \
      -o "${ZIP_PATH}"
    rm -rf "${CHROMIUM_CACHE_DIR}/chrome-linux"
    unzip -q "${ZIP_PATH}" -d "${CHROMIUM_CACHE_DIR}"
    rm -f "${ZIP_PATH}"
    CHROME_BIN="${CHROMIUM_CACHE_BIN}"
  fi
fi

if [ ! -x "${CHROME_BIN}" ]; then
  echo "Error: Pure Chromium binary not executable at ${CHROME_BIN}." >&2
  exit 1
fi

echo "==> Extension ID (pinned via manifest key): ${EXT_ID}"

cat > "${NMH_WRAPPER}" <<EOF
#!/usr/bin/env bash
export DORABORA_SOCKET_PATH="${SOCK_PATH}"
export DORABORA_DEV_SANDBOX="1"
exec "${ROOT_DIR}/target/debug/dorabora_nmh" "\$@"
EOF
chmod +x "${NMH_WRAPPER}"

# Register dev Native Messaging host in Chromium user config dirs and isolated profile.
for nmh_dir in \
  "${PROFILE_DIR}/NativeMessagingHosts" \
  "${HOME}/.config/chromium/NativeMessagingHosts" \
  "${HOME}/.config/google-chrome/NativeMessagingHosts"; do
  mkdir -p "${nmh_dir}"
  cat > "${nmh_dir}/com.dorabora.daemon.json" <<EOF
{
  "name": "com.dorabora.daemon",
  "description": "Dorabora local DEV daemon bridge",
  "path": "${NMH_WRAPPER}",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://${EXT_ID}/"
  ]
}
EOF
done

echo "==> Starting isolated DEV dorabora_daemon (<=30s unlock delay cap)..."
rm -f "${SOCK_PATH}"
DORABORA_DEV_SANDBOX=1 \
DORABORA_DRY_RUN=1 \
DORABORA_SOCKET_PATH="${SOCK_PATH}" \
DORABORA_STATE_PATH="${STATE_PATH}" \
  "${ROOT_DIR}/target/debug/dorabora_daemon" &
DAEMON_PID=$!

cleanup() {
  kill "${DAEMON_PID}" 2>/dev/null || true
  if [ -n "${CRX_HTTP_PID:-}" ]; then
    kill "${CRX_HTTP_PID}" 2>/dev/null || true
  fi
}
trap cleanup EXIT

for _ in $(seq 1 40); do
  [ -S "${SOCK_PATH}" ] && break
  sleep 0.1
done

echo "==> Launching pure Chromium (${CHROME_BIN}) with Dorabora extension + Terracotta theme..."
# Refresh cached theme pack when theme/manifest.json changed and keep Chromium's
# built-in New Tab Footer ("Dorabora" + "Customize Chromium") disabled in prefs.
mkdir -p "${PROFILE_DIR}/Default"
if [ -f "${PROFILE_DIR}/Default/Cached Theme.pak" ] && [ "${THEME_DIR}/manifest.json" -nt "${PROFILE_DIR}/Default/Cached Theme.pak" ]; then
  rm -f "${PROFILE_DIR}/Default/Cached Theme.pak"
fi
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

# Ensure Chromium Enterprise Policy is installed once (locks Dorabora against removal
# via ExtensionInstallForcelist, identical to production .deb postinst).
if [ ! -f "/etc/chromium/policies/managed/dorabora.json" ] || ! grep -q "${EXT_ID}" "/etc/chromium/policies/managed/dorabora.json" 2>/dev/null; then
  echo "==> Installing Chromium Managed Policy (locks Dorabora against uninstall, 1-time sudo)..."
  sudo "${ROOT_DIR}/scripts/install-chromium-policy.sh" || true
fi

# Serve signed CRX3 + updates.xml on loopback when managed policy is installed.
POLICY_LOCKED=0
if [ -f "/etc/chromium/policies/managed/dorabora.json" ] && grep -q "${EXT_ID}" "/etc/chromium/policies/managed/dorabora.json" 2>/dev/null; then
  POLICY_LOCKED=1
  if [ -f "${CRX_DIR}/dorabora.crx" ]; then
    python3 - "${CRX_DIR}" "${CRX_PORT}" <<'PY' >/dev/null 2>&1 &
import http.server, os, socketserver, sys
root, port = sys.argv[1], int(sys.argv[2])
class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".crx": "application/x-chrome-extension",
        ".xml": "application/xml; charset=utf-8",
    }
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=root, **kwargs)
    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()
    def log_message(self, *args):
        pass
socketserver.TCPServer.allow_reuse_address = True
with socketserver.TCPServer(("127.0.0.1", port), Handler) as httpd:
    httpd.serve_forever()
PY
    CRX_HTTP_PID=$!
    sleep 0.2
  fi
fi

# Suppress Chromium's built-in "Google API keys are missing" infobar (standard Debian/Arch convention).
export GOOGLE_API_KEY="no"
export GOOGLE_DEFAULT_CLIENT_ID="no"
export GOOGLE_DEFAULT_CLIENT_SECRET="no"

LOAD_EXT_ARG="${EXT_DIR},${THEME_DIR}"
if [ "${POLICY_LOCKED}" -eq 1 ]; then
  echo "==> Managed policy active: Dorabora extension is force-installed and locked against removal."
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
