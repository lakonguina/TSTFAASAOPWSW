# Dorabora Desktop (Linux)

Pure Chromium Linux distribution bundled with the Dorabora Manifest V3 extension, Warm Terracotta Material 3 theme, Native Messaging bridge (`dorabora_nmh`), and privileged systemd daemon (`dorabora_daemon`), powered by the shared Rust [`core/`](../core) and shared [`ui/`](../ui).

## 1-Click Install

The workflow [`.github/workflows/desktop-release.yml`](../.github/workflows/desktop-release.yml) builds two ready-to-install Linux packages:

- **`.deb` (Debian / Ubuntu / Mint)**: `sudo apt install ./Dorabora_*.deb`
  - Installs Pure Chromium + Dorabora launcher at `/opt/Dorabora/dorabora` (`/usr/bin/dorabora`)
  - Installs `/usr/bin/dorabora_daemon` and `/usr/bin/dorabora_nmh`
  - Installs Chromium Enterprise Policy locking the Dorabora extension against removal
  - Enables and starts `dorabora-daemon.service` and `dorabora-watchdog.timer`
- **`.AppImage` (any Linux distro)**: self-contained portable executable

## Local Development (isolated DEV sandbox with <=30s delay cap)

```bash
pnpm --dir ui install
./scripts/dev-chromium.sh
```
