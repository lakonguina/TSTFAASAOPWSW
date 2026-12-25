#!/usr/bin/env bash
# Single source of truth for bumping Desktop/Extension semver + Android versionCode together.
# Usage: ./scripts/bump-version.sh <desktop-semver> <android-version-code>
# Example: ./scripts/bump-version.sh 0.8.6 39
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "Usage: $0 <desktop-semver> <android-version-code>" >&2
  exit 1
fi

SEMVER="$1"
VCODE="$2"

if ! [[ "$SEMVER" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Invalid semver: $SEMVER (expected X.Y.Z)" >&2
  exit 1
fi
if ! [[ "$VCODE" =~ ^[0-9]+$ ]]; then
  echo "Invalid Android versionCode: $VCODE (expected integer)" >&2
  exit 1
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

python3 - "$ROOT" "$SEMVER" "$VCODE" <<'PY'
import pathlib, re, sys

root = pathlib.Path(sys.argv[1])
semver = sys.argv[2]
vcode = sys.argv[3]

for rel in (
    "desktop/app/package.json",
    "desktop/extension/manifest.json",
    "desktop/chromium/theme/manifest.json",
    "app/src/main/assets/gecko_extension/manifest.json",
):
    p = root / rel
    txt = p.read_text(encoding="utf-8")
    new_txt, n = re.subn(r'("version"\s*:\s*")[^"]+(")', rf'\g<1>{semver}\2', txt, count=1)
    assert n == 1, f"Failed to update {rel} version"
    p.write_text(new_txt, encoding="utf-8")

daemon_toml = root / "desktop/daemon/Cargo.toml"
toml_txt = daemon_toml.read_text(encoding="utf-8")
toml_new, n2 = re.subn(r'(?m)^(version\s*=\s*")[^"]+(")', rf'\g<1>{semver}\2', toml_txt, count=1)
assert n2 == 1, "Failed to update desktop/daemon/Cargo.toml version"
daemon_toml.write_text(toml_new, encoding="utf-8")

gradle = root / "app/build.gradle.kts"
g_txt = gradle.read_text(encoding="utf-8")
g_new = re.sub(r'(-PversionCode=)\d+', rf'\g<1>{vcode}', g_txt)
g_new, n3 = re.subn(r'(versionCode\s*=\s*\([^\n]+\)\s*\?:\s*)\d+', rf'\g<1>{vcode}', g_new, count=1)
g_new, n4 = re.subn(r'(versionName\s*=\s*\(\([^\n]+\)\s*\?:\s*)\d+', rf'\g<1>{vcode}', g_new, count=1)
assert n3 == 1 and n4 == 1, "Failed to update app/build.gradle.kts versionCode/versionName"
gradle.write_text(g_new, encoding="utf-8")

print(f"Synced desktop={semver}, android=v{vcode}")
PY
