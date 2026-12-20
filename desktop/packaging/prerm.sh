#!/bin/sh
# Pre-removal script for the TSTFAASAOPWSW Debian package.
# Stops and disables the systemd daemon on package removal (not on upgrade).

set -eu

if [ "${1:-}" = "remove" ] && [ -d /run/systemd/system ] &&
    command -v systemctl >/dev/null 2>&1; then
  systemctl stop tstfaasaopwsw-daemon.service || true
  systemctl disable tstfaasaopwsw-daemon.service || true
fi

exit 0
