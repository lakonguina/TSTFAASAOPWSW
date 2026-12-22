# TSTFAASAOPWSW

*The Software To Fight Algorithms As Strong As Optimus Prime Without Sheer Willpower.*

What if I told you that tomorrow you had to fight Optimus Prime bare-handed? You'd say
that's about the dumbest idea possible — you're going to get crushed. That's exactly what
you do every time you pick up your phone or sit at your PC. You're fighting algorithms
(Twitter/X, Instagram, YouTube, notifications…) as strong as a 30-meter robot. You just
underestimate them, because they have no physical body — they're purely digital.

So don't fight them every day. Commit your devices *for* you, once.

## Architecture (1 Rust Core + 1 Unified Chrome Material 3 UI)

A cross-platform self-discipline Chromium browser & system blocker (**Android** + **Linux PC**)
built on a single shared Rust domain engine and a single shared Google `Lit` + Material 3 WebUI:

- **`core/` & `core-ffi/` (Rust)** — Shared domain engine (`Store`, one-way reflection delay,
  schedules, daily quotas, rule lists, imported hosts blocklists, URL matching, `document_start`
  cosmetic script builder, and canonical JSON RPC dispatcher).
- **`ui/` (`Lit 3` + TypeScript + Material 3)** — Single Chrome Refresh interface shared 100%
  across PC and Android:
  - **Site Controls (`tune` icon in Omnibox)** for 1-click site/path blocking & feed hiding.
  - **Chrome Side Panel** (right drawer on PC / sliding bottom sheet on Android) for live
    *Blocking* (`Lists`, `Websites`, `Apps`), *Bookmarks*, *History*, and *Downloads* alongside the open page.
  - **`tst://newtab` & `tst://settings`** (`chrome://settings` layout) for global commitment,
    Material You *Appearance* (*Sage* default), installed applications, DNS firewall lockdown, and auto-updates.
- **`rules/` & `cosmetics.json`** — Shared CSP-immune `document_start` CSS/JS rules hiding
  feeds, Shorts, Reels, comments, thumbnails, and sidebars.
- **Thin Native Enforcement Hosts (Zero UI logic)**:
  - **`app/` (Android)** — Device Owner (`DevicePolicyManager` app freeze + default browser
    lock) + Always-On local DNS `VpnService` + native 120Hz Chromium `WebView` tab pool.
  - **`desktop/` (Linux PC)** — Privileged `systemd` daemon (`tst_daemon`: `nftables` DNS
    redirect + `/etc/hosts` + process enforcer) + Electron Chromium `<webview>` host, packaged
    for 1-click `.deb` / `.AppImage` installation.

## Build & Run

### Shared UI & Rust Core Tests
```bash
cargo test --workspace
./scripts/build-ui.sh
```

### Linux PC (Local DEV Mode — isolated `≤30s` delay sandbox)
```bash
pnpm --dir ui install
pnpm --dir desktop/app install
pnpm --dir desktop/app dev
```

### Android
Requires JDK 17+, Rust (`aarch64-linux-android`, `x86_64-linux-android`), `cargo-ndk`, and
Android NDK:
```bash
pnpm --dir ui install
./scripts/build-android-core.sh
./gradlew test assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Device Owner on a freshly reset phone (no Google account):
`adb shell dpm set-device-owner com.tstfaasaopwsw/.AdminReceiver`
Escape hatch:
`adb shell dpm remove-active-admin com.tstfaasaopwsw/.AdminReceiver`
