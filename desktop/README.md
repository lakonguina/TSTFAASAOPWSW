# TSTFAASAOPWSW — Desktop (Linux)

Partage le même cœur métier Rust ([`core/`](../core)) que la future intégration Android (UniFFI).

## Installation 1-clic (recommandé — zéro compilation locale)

Le workflow [`.github/workflows/desktop-release.yml`](../.github/workflows/desktop-release.yml) compile automatiquement deux paquets prêts à l'emploi (accessibles dans **Actions → Artifacts** ou dans **GitHub Releases** sur chaque tag `v*`) :

- **`.deb` (Debian / Ubuntu / Mint)** : double-clic (ou `sudo apt install ./TSTFAASAOPWSW_*.deb`). Installe automatiquement :
  - l'app desktop Tauri + navigateur embarqué + règles cosmétiques,
  - le daemon privilégié `/usr/bin/tst_daemon`,
  - le service `systemd` `tstfaasaopwsw-daemon.service` (activé et démarré automatiquement).
- **`.AppImage` (toutes distros Linux)** : 1 fichier autonome (tourne en mode autonome si le daemon `systemd` n'est pas installé).

## Développement local (optionnel)

### 1. Tester le CORE et le daemon (aucune dépendance GTK requise)

```bash
cargo test
cargo run -p tst_daemon
```

### 2. Compiler / lancer la coquille Tauri localement (Debian 13 / Ubuntu)

```bash
sudo apt update && sudo apt install -y \
  libwebkit2gtk-4.1-dev build-essential curl wget file \
  libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev

cd desktop/app
pnpm install
pnpm tauri dev
```
