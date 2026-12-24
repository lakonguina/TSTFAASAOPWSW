#!/bin/sh
# Pre-removal script for the Dorabora Debian package.
# Enforces Pluckeye-style delay-gated uninstall when a wait timer is active.

set -eu

if [ "${1:-}" = "remove" ]; then
  STATE_FILE="/var/lib/dorabora/state.json"
  AUTH_FILE="/var/lib/dorabora/uninstall_authorized"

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
    print("no")
' "$STATE_FILE" 2>/dev/null || echo "no")"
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

  if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
    systemctl stop dorabora-daemon.service || true
    systemctl disable dorabora-daemon.service || true
  fi
  if command -v nft >/dev/null 2>&1; then
    nft delete table inet dorabora || true
  fi
fi

exit 0
