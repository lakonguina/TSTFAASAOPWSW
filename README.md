# TSTFAASAOPWSW

*The Software To Fight Algorithms As Strong As Optimus Prime Without Sheer Willpower.*

What if I told you that tomorrow you had to fight Optimus Prime bare-handed? You'd say
that's about the dumbest idea possible — you're going to get crushed. That's exactly what
you do every time you pick up your phone or sit at your PC. You're fighting algorithms
(Twitter/X, Instagram, YouTube, notifications…) as strong as a 30-meter robot. You just
underestimate them, because they have no physical body — they're purely digital.

So don't fight them every day. Commit your devices *for* you, once.

## What it does

A cross-platform self-discipline browser & blocker (**Android** + **Linux PC**) powered by a
single shared Rust **`CORE`** and shared cosmetic rule packs:

- **One-way commitment**: tightening (blocking an app/site, hiding a feed, narrowing hours,
  lowering a quota, raising the delay) is immediate; loosening always waits for the
  reflection delay (global or per-list) while staying locked with a live countdown.
- **Lists & schedules**: organize rules into Spotify-style lists (or imported hosts
  blocklists), each with optional **allowed hours**, **daily minutes quotas** (shared across
  web, feeds, and apps), and its own **reflection delay**.
- **Embedded distraction-free browser**: blocks domains and specific URL paths (e.g.
  `x.com/explore`), and hides feeds, Shorts, Reels, comments, thumbnails, and sidebars using
  CSP-immune, language-independent rules shared across Android and PC.
- **System-level enforcement**:
  - **Android**: Device Owner (freeze apps, block reinstalls) + always-on local DNS VPN +
    embedded Chromium `WebView` browser.
  - **Linux PC**: standalone Chromium (`Electron` + `WebContentsView`) browser + privileged
    `systemd` daemon (`tst_daemon`) packaged for 1-click `.deb` / `.AppImage` installation.

## Project layout

- `core/` — Shared Rust domain engine (`Store`, reflection delay, schedules, quotas, lists,
  blocklists, URL matching, `document_start` cosmetic script builder, reconcile plans).
- `core-ffi/` — UniFFI bridge exposing `core/` to Android Kotlin (`com.tstfaasaopwsw.core`).
- `app/` — Android app (Jetpack Compose + Chromium `WebView` + Device Owner + DNS VPN).
- `desktop/app/` — Linux PC app (Electron Chromium + TypeScript + embedded multi-tab browser).
- `desktop/daemon/` — Privileged Linux `systemd` enforcement daemon (`tst_daemon`).
- `rules/` & `cosmetics.json` — Shared cosmetic rules embedded in `core/` for both Android and PC.

## Build & install

### Android
Requires JDK 17, Rust (`aarch64-linux-android`, `x86_64-linux-android`), `cargo-ndk`, and the
Android NDK:

```bash
./scripts/build-android-core.sh
./gradlew test assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Device Owner on a freshly reset phone (no Google account):
`adb shell dpm set-device-owner com.tstfaasaopwsw/.AdminReceiver`
Escape hatch:
`adb shell dpm remove-active-admin com.tstfaasaopwsw/.AdminReceiver`

### Linux PC
1-click `.deb` / `.AppImage` builds are published on GitHub Releases (`desktop-v*`).
To run locally in dev mode:

```bash
pnpm --dir desktop/app install
pnpm --dir desktop/app dev
```
