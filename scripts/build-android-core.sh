#!/usr/bin/env bash
# Builds the shared Rust core (`dorabora_core_ffi`) for Android ABIs and regenerates
# the UniFFI Kotlin bindings in `app/src/main/java/`.
#
# Environment toggles:
#   ANDROID_ABIS    Space-separated ABIs to cross-compile (default: "arm64-v8a x86_64").
#                   Release CI passes ANDROID_ABIS="arm64-v8a" to avoid compiling unused x86_64.
#   SKIP_NDK_BUILD  Set to 1 to only regenerate Kotlin UniFFI bindings (used by fast CI checks).
#   SKIP_UI_BUILD   Set to 1 when `./scripts/build-ui.sh` was already run by the caller.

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

  echo "==> Building host library for UniFFI metadata..."
  cargo build -p dorabora_core_ffi

  echo "==> Generating Kotlin bindings in ${kotlin_out_dir}/com/dorabora/core..."
  cargo run -p dorabora_core_ffi --bin uniffi-bindgen -- generate \
    --library "${root_dir}/target/debug/libdorabora_core_ffi.so" \
    --language kotlin \
    --config "${root_dir}/core-ffi/uniffi.toml" \
    --out-dir "${kotlin_out_dir}"

  if [[ "${SKIP_NDK_BUILD:-0}" != "1" ]]; then
    if ! command -v cargo-ndk >/dev/null 2>&1; then
      err "Missing cargo-ndk. Install once with: cargo install cargo-ndk"
      exit 1
    fi

    local abis_str="${ANDROID_ABIS:-arm64-v8a x86_64}"
    local -a ndk_args=()
    for abi in ${abis_str}; do
      ndk_args+=(-t "${abi}")
    done

    echo "==> Cross-compiling Android .so libraries (${abis_str})..."
    cargo ndk \
      "${ndk_args[@]}" \
      -o "${jni_libs_dir}" \
      build -p dorabora_core_ffi --release
  fi

  if [[ "${SKIP_UI_BUILD:-0}" != "1" ]] && command -v pnpm >/dev/null 2>&1; then
    "${script_dir}/build-ui.sh"
  fi

  echo "Done."
}

main "$@"
