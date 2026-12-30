#!/usr/bin/env bash
# Collect the license texts of the Bun runtime again after its version changed: bash tools/bun-notices.sh 1.4.5
# Writes licenses/reviewed/bun-VERSION.txt. Downloads from GitHub, crates.io and npm; sends nothing else.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
version=${1:?usage: bash tools/bun-notices.sh VERSION}
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:/src" -w /src "$python" \
    python -B tools/bun-notices.py "$version" "licenses/reviewed/bun-$version.txt"
