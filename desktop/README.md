# Dorabora — Desktop (Linux)

Hôte Chromium minimal (`Electron` + `<webview>` persistants + daemon privilégié `dorabora_daemon`)
propulsé par le cœur Rust [`core/`](../core) et l'interface unifiée [`ui/`](../ui) (`Lit` + Google Material 3).

## Installation 1-clic (recommandé)

Le workflow [`.github/workflows/desktop-release.yml`](../.github/workflows/desktop-release.yml) compile automatiquement deux paquets prêts à l'emploi :

- **`.deb` (Debian / Ubuntu / Mint)** : `sudo apt install ./Dorabora_*.deb`
  - Installe le navigateur Chromium `/opt/Dorabora/dorabora` (`/usr/bin/dorabora`),
  - Installe le daemon système `/usr/bin/dorabora_daemon` (pare-feu DNS `nftables` + blocage d'applications),
  - Active et démarre automatiquement `dorabora-daemon.service`.
- **`.AppImage` (toutes distros Linux)** : exécutable autonome.

## Développement local (mode DEV isolé ≤30s)

```bash
pnpm --dir ui install
pnpm --dir desktop/app install
pnpm --dir desktop/app dev
```
