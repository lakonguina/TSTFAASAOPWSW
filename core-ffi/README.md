# `core-ffi`: Bridge UniFFI Rust -> Android (Kotlin)

Expose l'intégralité du cœur métier Rust ([`core/`](../core)) au projet Android Kotlin (`com.dorabora.core`) sans maintenir de fichier `.udl` séparé.

## Ce qui est exposé à Kotlin

- **Fonctions pures** : `urlHost`, `urlPath`, `matchesDomain`, `matchesUrl`, `parseBlocklist`, `suffixMatch`, `formatDelay`, `elementCatalog`, `blocklistPresets`, `defaultServices`, `delayChoicesMinutes`.
- **Objet thread-safe `CoreStore`** :
  - `CoreStore.open("${context.filesDir}/state.json")` (persistance JSON atomique)
  - `CoreStore.inMemory()` (tests JUnit JVM instantanés)
  - Toutes les mutations *one-way* (`blockApp`, `unblockApp`, `blockWeb`, `unblockWeb`, `enableElement`, `disableElement`, `requestDelay`, `requestListDelay`, `requestWindow`, `requestQuota`, `createList`, `removeImportedList`, `tickUsage`, `addBookmark`, `addHistory`, `saveTabs`, …)
  - `reconcile()` → `FfiReconcilePlan` (plan déclaratif à pousser vers `DevicePolicyManager`, `FilterVpnService`, `ElementHider`, `PolicyAlarm`)
  - `snapshot()` → `FfiSnapshot`
  - `exportJson()` / `importJson()` (prêt pour la synchro PC ↔ Android)

## Intégration dans `app/` (1 fois)

1. Ajouter la dépendance JNA dans `app/build.gradle.kts` (requise par UniFFI Kotlin) :
   ```kotlin
   implementation("net.java.dev.jna:jna:5.15.0@aar")
   ```
2. Installer les prérequis NDK (une seule fois) :
   ```bash
   rustup target add aarch64-linux-android x86_64-linux-android
   cargo install cargo-ndk
   ```
   *(+ Android NDK depuis Android Studio → SDK Manager → SDK Tools → NDK)*
3. Lancer le script de build :
   ```bash
   ./scripts/build-android-core.sh
   ```
   Cela génère `app/src/main/java/com/dorabora/core/dorabora_core_ffi.kt` et les `.so` dans `app/src/main/jniLibs/{arm64-v8a,x86_64}/libdorabora_core_ffi.so`.
