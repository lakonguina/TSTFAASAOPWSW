# TSTFAASAOPWSW — Desktop (Linux)

Partage le même cœur métier Rust ([`core/`](../core)) et les mêmes règles cosmétiques ([`rules/`](../rules)) qu'Android.

## Installation 1-clic (recommandé — zéro compilation locale)

Le workflow [`.github/workflows/desktop-release.yml`](../.github/workflows/desktop-release.yml) compile automatiquement deux paquets prêts à l'emploi (accessibles dans **Actions → Artifacts** ou dans **GitHub Releases** sur chaque tag `desktop-v*`) :

- **`.deb` (Debian / Ubuntu / Mint)** : double-clic (ou `sudo apt install ./TSTFAASAOPWSW_*.deb`). Installe automatiquement :
  - l'app desktop Chromium (`Electron`) + navigateur embarqué + règles cosmétiques,
  - le daemon privilégié `/usr/bin/tst_daemon`,
  - le service `systemd` `tstfaasaopwsw-daemon.service` (activé et démarré automatiquement).
- **`.AppImage` (toutes distros Linux)** : 1 fichier autonome (tourne en mode autonome si le daemon `systemd` n'est pas installé).

## Développement local (optionnel)

### 1. Tester le CORE et le daemon

```bash
cargo test --workspace
cargo run -p tst_daemon
```

### 2. Lancer l'application Chromium localement (mode DEV isolé ≤30s)

```bash
pnpm --dir desktop/app install
pnpm --dir desktop/app dev
```
