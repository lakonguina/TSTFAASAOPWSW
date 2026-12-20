#!/bin/sh
# Post-installation script for the TSTFAASAOPWSW Debian package.
# Registers and starts the privileged systemd enforcement daemon when available.

set -eu

if [ -x /usr/bin/tst_daemon ]; then
  chmod 0755 /usr/bin/tst_daemon || true
fi

if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload || true
  systemctl enable tstfaasaopwsw-daemon.service || true
  systemctl restart tstfaasaopwsw-daemon.service || true
fi

exit 0
