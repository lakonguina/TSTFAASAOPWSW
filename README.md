# Dorabora

Quit the screen. Win the decade.

Dorabora is a browser and system-level blocker for Linux and Android that makes it impossible to bypass your own rules on impulse. Blocking takes one click; unlocking always enforces your chosen wait time across apps, websites, feeds, and uninstallation.

- Website & installers: [dorabora.web.app](https://dorabora.web.app)
- Uninstall guide: [dorabora.web.app/uninstall](https://dorabora.web.app/uninstall)

## Run locally

### Prerequisites

- Rust (`cargo`, `rustfmt`, `clippy`)
- Node.js 22+ and `pnpm` 10+
- For Android builds: JDK 17+, Android SDK & NDK, `cargo-ndk`, Rust targets `aarch64-linux-android` and `x86_64-linux-android`

### Rust core & shared UI tests

```bash
pnpm --dir ui install
cargo test --workspace
./scripts/build-ui.sh
```

### Linux PC (local dev mode, isolated sandbox with <=30s max unlock delay)

```bash
pnpm --dir ui install
pnpm --dir desktop/app install
pnpm --dir desktop/app dev
```

Build `.deb` and `.AppImage` packages locally:

```bash
pnpm --dir desktop/app run dist
```

### Android

```bash
pnpm --dir ui install
./scripts/build-android-core.sh
./gradlew test assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Enable Device Owner on a fresh phone (no accounts signed in):

```bash
adb shell dpm set-device-owner com.dorabora/.AdminReceiver
```

Remove Device Owner in local testing:

```bash
adb shell dpm remove-active-admin com.dorabora/.AdminReceiver
```
