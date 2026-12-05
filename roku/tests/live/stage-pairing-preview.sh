#!/usr/bin/env bash
# Package the normal Roku app with its HTTPS pairing preview enabled.
set -euo pipefail
if [ "$#" -lt 2 ] || [ "$#" -gt 3 ]; then
    echo "usage: stage-pairing-preview.sh <trusted HTTPS origin> <new output ZIP> [public test CA PEM]" >&2
    exit 2
fi
origin=$1
[[ "$origin" =~ ^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?$ ]] || { echo "Use an HTTPS origin with no path." >&2; exit 2; }
if [[ "$origin" =~ :([0-9]+)$ ]] && (( 10#${BASH_REMATCH[1]} < 1 || 10#${BASH_REMATCH[1]} > 65535 )); then
    echo "Use a valid HTTPS port." >&2
    exit 2
fi
roku_root=$(cd "$(dirname "$0")/../.." && pwd)
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
"$roku_root/scripts/stage.sh" "$stage"
printf 'nx_pairing_preview_origin=%s\n' "$origin" >> "$stage/manifest"
if [ "$#" -eq 3 ]; then
    openssl x509 -in "$3" -out "$stage/data/roku-preview-ca.pem"
    printf 'nx_pairing_preview_test_ca=1\n' >> "$stage/manifest"
fi
"$roku_root/scripts/stamp-manifest.sh" "$stage" --test-data >/dev/null
python3 - "$stage" "$2" <<'PY'
import sys
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

stage = Path(sys.argv[1])
with ZipFile(sys.argv[2], "x", ZIP_DEFLATED) as package:
    for path in sorted(stage.rglob("*")):
        if path.is_file():
            package.write(path, path.relative_to(stage))
PY
