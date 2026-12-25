#!/usr/bin/env bash
# Builds the unified Chrome Material 3 WebUI (`@dorabora/ui`, Lit + TypeScript)
# and syncs the production bundle into Android assets + shared WebExtension cosmetics.

set -euo pipefail

main() {
  local script_dir
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  local root_dir
  root_dir="$(cd "${script_dir}/.." && pwd)"
  readonly root_dir

  cd "${root_dir}"

  if [[ "${SKIP_UI_TESTS:-0}" != "1" ]]; then
    echo "==> Running @dorabora/ui unit tests..."
    pnpm --dir "${root_dir}/ui" test
    echo "==> Running MV3 extension unit tests..."
    node --test "${root_dir}/desktop/extension/"*.test.mjs
  fi

  echo "==> Building @dorabora/ui production bundle..."
  pnpm --dir "${root_dir}/ui" run build

  echo "==> Syncing bundle to app/src/main/assets/ui..."
  rm -rf "${root_dir}/app/src/main/assets/ui"
  mkdir -p "${root_dir}/app/src/main/assets"
  cp -r "${root_dir}/ui/dist" "${root_dir}/app/src/main/assets/ui"

  echo "==> Syncing shared PC/Android WebExtension cosmetics..."
  python3 "${root_dir}/scripts/compile-cosmetics.py"

  echo "Done. Shared WebUI synced."
}

main "$@"
