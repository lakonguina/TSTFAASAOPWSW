#!/bin/sh
# Pre-removal script for the Dorabora Debian package.
# Enforces Pluckeye-style delay-gated uninstall when a wait timer is active.

set -eu

ACTION="${1:-}"
STATE_FILE="/var/lib/dorabora/state.json"
AUTH_FILE="/var/lib/dorabora/uninstall_authorized"

unlock_immutable_files() {
  if command -v chattr >/dev/null 2>&1; then
    for f in \
      /usr/bin/dorabora_daemon \
      /usr/bin/dorabora_nmh \
      /lib/systemd/system/dorabora-daemon.service \
      /lib/systemd/system/dorabora-watchdog.service \
      /lib/systemd/system/dorabora-watchdog.timer \
      /var/lib/dpkg/info/dorabora.prerm \
      /etc/chromium/policies/managed/dorabora.json \
      /etc/opt/chrome/policies/managed/dorabora.json \
      /etc/chromium/native-messaging-hosts/com.dorabora.daemon.json \
      /etc/opt/chrome/native-messaging-hosts/com.dorabora.daemon.json \
      /etc/hosts; do
      [ -e "$f" ] && chattr -i "$f" 2>/dev/null || true
    done
  fi
}

if [ "$ACTION" = "upgrade" ]; then
  # Allow legitimate package upgrades to replace protected files cleanly;
  # postinst + dorabora_daemon immediately re-apply immutability afterwards.
  unlock_immutable_files
  exit 0
fi

if [ "$ACTION" = "remove" ] || [ "$ACTION" = "purge" ] || [ "$ACTION" = "deconfigure" ]; then
  if [ -f "$STATE_FILE" ] && [ ! -f "$AUTH_FILE" ]; then
    HAS_DELAY="no"
    if command -v python3 >/dev/null 2>&1; then
      HAS_DELAY="$(python3 -c '
import json, sys
try:
    s = json.load(open(sys.argv[1]))
    d = int(s.get("delay_minutes") or 0)
    ld = max([int(v or 0) for v in (s.get("list_delays") or {}).values()] or [0])
    print("yes" if max(d, ld) > 0 and not s.get("uninstall_authorized") else "no")
except Exception:
    print("yes")
' "$STATE_FILE" 2>/dev/null || echo "yes")"
    else
      # POSIX fallback when python3 is unavailable: fail closed if a non-zero delay is present.
      if grep -Eq '"delay_minutes"[[:space:]]*:[[:space:]]*[1-9]' "$STATE_FILE" 2>/dev/null; then
        if ! grep -Eq '"uninstall_authorized"[[:space:]]*:[[:space:]]*true' "$STATE_FILE" 2>/dev/null; then
          HAS_DELAY="yes"
        fi
      fi
    fi

    if [ "$HAS_DELAY" = "yes" ]; then
      echo "" >&2
      echo "ERROR: Dorabora uninstall is locked by your active wait timer." >&2
      echo "Open Dorabora -> Settings -> Uninstall Dorabora and wait out your countdown first." >&2
      echo "Full instructions: https://dorabora.web.app/uninstall" >&2
      echo "" >&2
      exit 1
    fi
  fi

  unlock_immutable_files
  if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
    systemctl stop dorabora-watchdog.timer dorabora-watchdog.service || true
    systemctl disable dorabora-watchdog.timer dorabora-watchdog.service || true
    systemctl stop dorabora-daemon.service || true
    systemctl disable dorabora-daemon.service || true
  fi
  if command -v nft >/dev/null 2>&1; then
    nft delete table inet dorabora || true
  fi
  rm -f \
    /etc/chromium/policies/managed/dorabora.json \
    /etc/opt/chrome/policies/managed/dorabora.json \
    /etc/chromium/native-messaging-hosts/com.dorabora.daemon.json \
    /etc/opt/chrome/native-messaging-hosts/com.dorabora.daemon.json || true
fi

exit 0
