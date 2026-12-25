#!/usr/bin/env bash
set -euo pipefail

# Installs Chromium & Chrome Enterprise Managed Policy locking Dorabora against
# uninstall/disable (`ExtensionInstallForcelist`) and disabling the Chromium NTP footer.
# Usage:
#   sudo ./scripts/install-chromium-policy.sh        # local dev loopback CRX server
#   sudo ./scripts/install-chromium-policy.sh --prod # production HTTPS updates.xml

EXT_ID="oclcgaodkiogpemoldgomamcodpjjaap"
UPDATE_URL="http://127.0.0.1:43821/updates.xml"
if [ "${1:-}" = "--prod" ]; then
  UPDATE_URL="https://dorabora.web.app/extension/updates.xml"
fi

if [ "$(id -u)" -ne 0 ]; then
  echo "Run with sudo: sudo $0 $*" >&2
  exit 1
fi

for dir in /etc/chromium/policies/managed /etc/opt/chrome/policies/managed; do
  mkdir -p "${dir}"
  cat > "${dir}/dorabora.json" <<EOF
{
  "IncognitoModeAvailability": 1,
  "BrowserGuestModeEnabled": false,
  "BrowserAddPersonEnabled": false,
  "NTPFooterExtensionAttributionEnabled": false,
  "NTPFooterManagementNoticeEnabled": false,
  "ExtensionInstallForcelist": [
    "${EXT_ID};${UPDATE_URL}"
  ]
}
EOF
  chmod 0644 "${dir}/dorabora.json"
  echo "Installed ${dir}/dorabora.json (${UPDATE_URL})"
done
