#!/bin/sh
# Pre-removal script for the Dorabora Debian package.
# Stops and disables the systemd daemon and clears nftables rules on removal.

set -eu

if [ "${1:-}" = "remove" ]; then
  if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
    systemctl stop dorabora-daemon.service || true
    systemctl disable dorabora-daemon.service || true
  fi
  if command -v nft >/dev/null 2>&1; then
    nft delete table inet dorabora || true
  fi
fi

exit 0
