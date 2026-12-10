#!/usr/bin/env bash
# Run Bun in the pinned container, inside backend/. Examples:
#   bash tools/bun.sh add --exact some-package     # add a dependency (bundled into the executable: license-check it)
#   bash tools/bun.sh install                      # refresh bun.lock after editing package.json
#   bash tools/bun.sh run check && bash tools/bun.sh test
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
bun=oven/bun@sha256:3dddea58e1f8f2240eca906b023fedb944f9a8352515a35309fd0c879fe00aaa
exec docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD/backend:/src" -w /src "$bun" bun "$@"
