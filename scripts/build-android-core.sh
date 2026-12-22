#!/usr/bin/env bash
# Builds the shared Rust core (`tst_core_ffi`) for Android ABIs (arm64-v8a and
# x86_64) and regenerates the UniFFI Kotlin bindings in `app/src/main/java/`.
#
# Prerequisites (one-time):
#   rustup target add aarch64-linux-android x86_64-linux-android
#   cargo install cargo-ndk
#   Install Android NDK via Android Studio SDK Manager (ANDROID_NDK_HOME).

set -euo pipefail

err() {
  echo "[$(date +'%Y-%m-%dT%H:%M:%S%z')]: $*" >&2
}

main() {
  local script_dir
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  local root_dir
  root_dir="$(cd "${script_dir}/.." && pwd)"
  readonly root_dir

  local jni_libs_dir="${root_dir}/app/src/main/jniLibs"
  local kotlin_out_dir="${root_dir}/app/src/main/java"
  readonly jni_libs_dir kotlin_out_dir

  cd "${root_dir}"

  if ! command -v cargo-ndk >/dev/null 2>&1; then
    err "Missing cargo-ndk. Install once with: cargo install cargo-ndk"
    exit 1
  fi

  echo "==> Building host library for UniFFI metadata..."
  cargo build -p tst_core_ffi

  echo "==> Generating Kotlin bindings in ${kotlin_out_dir}/com/tstfaasaopwsw/core..."
  cargo run -p tst_core_ffi --bin uniffi-bindgen -- generate \
    --library "${root_dir}/target/debug/libtst_core_ffi.so" \
    --language kotlin \
    --config "${root_dir}/core-ffi/uniffi.toml" \
    --out-dir "${kotlin_out_dir}"

  echo "==> Cross-compiling Android .so libraries (arm64-v8a, x86_64)..."
  cargo ndk \
    -t arm64-v8a \
    -t x86_64 \
    -o "${jni_libs_dir}" \
    build -p tst_core_ffi --release

  if command -v pnpm >/dev/null 2>&1; then
    "${script_dir}/build-ui.sh"
  fi

  echo "Done. Native libraries written to ${jni_libs_dir}."
}

main "$@"
