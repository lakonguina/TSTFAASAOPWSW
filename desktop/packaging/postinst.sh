#!/bin/bash
# Post-installation script for the Dorabora Debian package.
# Sets up the Electron launcher symlink, Chromium sandbox / AppArmor profile,
# and registers + starts the privileged systemd enforcement daemon.

if type update-alternatives >/dev/null 2>&1; then
    if [ -L '/usr/bin/${executable}' -a -e '/usr/bin/${executable}' -a "`readlink '/usr/bin/${executable}'`" != '/etc/alternatives/${executable}' ]; then
        rm -f '/usr/bin/${executable}'
    fi
    update-alternatives --install '/usr/bin/${executable}' '${executable}' '/opt/${sanitizedProductName}/${executable}' 100 || ln -sf '/opt/${sanitizedProductName}/${executable}' '/usr/bin/${executable}'
    update-alternatives --install /usr/bin/x-www-browser x-www-browser '/usr/bin/${executable}' 90 || true
    update-alternatives --install /usr/bin/gnome-www-browser gnome-www-browser '/usr/bin/${executable}' 90 || true
else
    ln -sf '/opt/${sanitizedProductName}/${executable}' '/usr/bin/${executable}'
fi

if ! { [[ -L /proc/self/ns/user ]] && unshare --user true; }; then
    chmod 4755 '/opt/${sanitizedProductName}/chrome-sandbox' || true
else
    chmod 0755 '/opt/${sanitizedProductName}/chrome-sandbox' || true
fi

if hash update-mime-database 2>/dev/null; then
    update-mime-database /usr/share/mime || true
fi

if hash update-desktop-database 2>/dev/null; then
    update-desktop-database /usr/share/applications || true
fi

if apparmor_status --enabled > /dev/null 2>&1; then
  APPARMOR_PROFILE_SOURCE='/opt/${sanitizedProductName}/resources/apparmor-profile'
  APPARMOR_PROFILE_TARGET='/etc/apparmor.d/${executable}'
  if apparmor_parser --skip-kernel-load --debug "$APPARMOR_PROFILE_SOURCE" > /dev/null 2>&1; then
    cp -f "$APPARMOR_PROFILE_SOURCE" "$APPARMOR_PROFILE_TARGET"
    if ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; } && hash apparmor_parser 2>/dev/null; then
      apparmor_parser --replace --write-cache --skip-read-cache "$APPARMOR_PROFILE_TARGET" || true
    fi
  fi
fi

if [ -e /usr/bin/dorabora_daemon ]; then
  chmod 0755 /usr/bin/dorabora_daemon || true
fi
if [ -e '/opt/${sanitizedProductName}/resources/dorabora_daemon' ]; then
  chmod 0755 '/opt/${sanitizedProductName}/resources/dorabora_daemon' || true
fi

if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload || true
  systemctl enable dorabora-daemon.service || true
  systemctl restart dorabora-daemon.service || true
  systemctl enable --now dorabora-watchdog.timer || true
fi

exit 0
