#!/usr/bin/env bash
# Builds the unified Chrome Material 3 WebUI (`@dorabora/ui`, Lit + TypeScript)
# and syncs the production bundle into both the Desktop Electron host and
# the Android WebView assets directory.

set -euo pipefail

main() {
  local script_dir
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  local root_dir
  root_dir="$(cd "${script_dir}/.." && pwd)"
  readonly root_dir

  cd "${root_dir}"

  echo "==> Running @dorabora/ui unit tests and production build..."
  pnpm --dir "${root_dir}/ui" test
  pnpm --dir "${root_dir}/ui" run build

  echo "==> Syncing bundle to desktop/app/dist and app/src/main/assets/ui..."
  rm -rf "${root_dir}/desktop/app/dist" "${root_dir}/app/src/main/assets/ui"
  mkdir -p "${root_dir}/desktop/app" "${root_dir}/app/src/main/assets"
  cp -r "${root_dir}/ui/dist" "${root_dir}/desktop/app/dist"
  cp -r "${root_dir}/ui/dist" "${root_dir}/app/src/main/assets/ui"

  echo "==> Syncing shared PC/Android WebExtension cosmetics..."
  python3 "${root_dir}/scripts/compile-cosmetics.py"

  echo "Done. Shared WebUI synced to Desktop and Android."
}

main "$@"
