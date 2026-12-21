#!/bin/sh
# Pre-removal script for the TSTFAASAOPWSW Debian package.
# Stops and disables the systemd daemon and clears nftables rules on removal.

set -eu

if [ "${1:-}" = "remove" ]; then
  if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
    systemctl stop tstfaasaopwsw-daemon.service || true
    systemctl disable tstfaasaopwsw-daemon.service || true
  fi
  if command -v nft >/dev/null 2>&1; then
    nft delete table inet tstfaasaopwsw || true
  fi
fi

exit 0
