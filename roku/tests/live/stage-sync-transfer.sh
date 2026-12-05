#!/usr/bin/env bash
# Build an isolated diagnostic ZIP. This script does not connect to a Roku.
set -euo pipefail
if [ "$#" -lt 2 ] || [ "$#" -gt 3 ]; then
    echo "usage: stage-sync-transfer.sh <HTTPS fixture origin> <output ZIP> [public fixture CA PEM]" >&2
    exit 2
fi
origin=$1
output=$2
if [[ ! "$origin" =~ ^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?$ ]]; then
    echo "Use an HTTPS fixture origin with an optional port." >&2
    exit 2
fi

roku_root=$(cd "$(dirname "$0")/../.." && pwd)
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
"$roku_root/scripts/stage.sh" "$stage"
cp "$roku_root/tests/live/SyncTransferMain.brs" "$stage/source/main.brs"
printf '%s\n' "$origin" > "$stage/data/sync-transfer-origin.txt"
if [ "$#" -eq 3 ]; then
    # Re-encode the public certificate so no private key or other PEM blocks enter the ZIP.
    openssl x509 -in "$3" -out "$stage/data/sync-transfer-ca.pem"
fi
"$roku_root/scripts/stamp-manifest.sh" "$stage" --test-data >/dev/null
python3 - "$stage" "$output" <<'PY'
import sys
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

stage = Path(sys.argv[1])
with ZipFile(sys.argv[2], "x", ZIP_DEFLATED) as package:
    for path in sorted(stage.rglob("*")):
        if path.is_file():
            package.write(path, path.relative_to(stage))
PY
