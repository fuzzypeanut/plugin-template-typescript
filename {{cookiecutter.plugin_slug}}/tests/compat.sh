#!/usr/bin/env bash
# Platform compatibility (pinned suite manifest plus a scheduled run against the latest platform).
#   bash tests/compat.sh          against the platform commit pinned in compat/suite.json
#   bash tests/compat.sh latest   against the newest platform: its latest v* release tag, else main
# Everything runs in pinned containers; the host needs only Docker, bash and git.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
mode=${1:-pinned}
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
bun=oven/bun@sha256:3dddea58e1f8f2240eca906b023fedb944f9a8352515a35309fd0c879fe00aaa
# The Node image web.Dockerfile builds with; it builds the platform's TypeScript SDK.
node=node@sha256:49f7adaf9f1574bc45c20ea317139b39a59d7e758d0e93745e112fd85cb42623
suite() { sed -n "s/.*\"$1\": \"\([^\"]*\)\".*/\1/p" compat/suite.json | head -1; }
repository=$(suite repository)
pinned=$(suite commit)
work=$(mktemp -d "${TMPDIR:-/tmp}/fp-compat.XXXXXXXX")
chmod 755 "$work"
cleanup() { docker run --rm --network none -v "$work:/work" --entrypoint sh "$python" -c 'rm -rf /work/* /work/.[!.]*' || true; rmdir "$work" 2>/dev/null || true; }
trap cleanup EXIT
step() { printf '\n== %s\n' "$*"; }

case "$mode" in
    pinned)
        commit=$pinned
        # Everything taken from the platform names the suite manifest's commit (update-platform-sdk skill).
        for file in contracts/README.md AGENTS.md backend/src/sdk/README.md; do
            [[ -f "$file" ]] || continue
            others=$(grep -o 'fuzzypeanut/fuzzypeanut/blob/[0-9a-f]\{40\}\|commit `[0-9a-f]\{40\}`\|pins (`[0-9a-f]\{40\}`)' "$file" \
                | grep -o '[0-9a-f]\{40\}' | grep -v "^$pinned\$" | sort -u || true)
            [[ -z "$others" ]] || { echo "FAIL $file names platform commit $others, compat/suite.json pins $pinned"; exit 1; }
        done
        echo "PASS the platform pins in contracts/README.md, AGENTS.md and the vendored SDK match the suite manifest ($pinned)" ;;
    latest)
        tag=$(git ls-remote --tags --refs "$repository" 'v*' | sed 's|.*refs/tags/||' | sort -V | tail -1)
        if [[ -n "$tag" ]]; then
            # An annotated tag's peeled entry (^{}) names its commit; a lightweight tag names it directly.
            commit=$(git ls-remote "$repository" "refs/tags/$tag" "refs/tags/$tag^{}" | sort -k2 | tail -1 | cut -f1)
        else
            tag=main
            commit=$(git ls-remote "$repository" refs/heads/main | cut -f1)
        fi
        echo "Latest platform: $tag at $commit (pinned: $pinned)" ;;
    *) echo "usage: bash tests/compat.sh [pinned|latest]" >&2; exit 2 ;;
esac
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || { echo "FAIL could not resolve the platform commit"; exit 1; }

step "Platform $commit"
git init -q "$work/platform"
git -C "$work/platform" fetch -q --depth 1 "$repository" "$commit"
git -C "$work/platform" -c advice.detachedHead=false checkout -q FETCH_HEAD
if [[ "$mode" == pinned ]]; then
    cmp -s contracts/plugin-manifest.schema.json "$work/platform/contracts/plugin-manifest.schema.json" || {
        echo "FAIL contracts/plugin-manifest.schema.json differs from the platform's schema at $commit"; exit 1; }
    echo "PASS the vendored manifest schema is byte-identical to the platform's"
    for copy in fp.mail.receiver-1.0.0.openapi.json conformance/mail_receiver.py; do
        [[ -f "contracts/$copy" ]] || continue
        cmp -s "contracts/$copy" "$work/platform/contracts/services/$copy" || {
            echo "FAIL contracts/$copy differs from the platform's file at $commit"; exit 1; }
        echo "PASS contracts/$copy is byte-identical to the platform's"
    done
    if [[ -f backend/src/sdk/services.ts ]]; then
        cmp -s backend/src/sdk/services.ts "$work/platform/components/sdk-typescript/src/services.ts" || {
            echo "FAIL backend/src/sdk/services.ts differs from the platform's SDK at $commit"; exit 1; }
        echo "PASS the vendored SDK file is byte-identical to the platform's"
    fi
fi

step "Manifest against the platform's schema"
docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD:/src:ro" -v "$work/platform:/platform:ro" "$python" sh -ec '
    pip install -q --disable-pip-version-check --no-deps --require-hashes --target /tmp/deps -r /src/tests/fixtures/requirements.lock
    PYTHONPATH=/tmp/deps python -B /src/tests/fixtures/validate-manifest.py /platform/contracts/plugin-manifest.schema.json /src/plugin.json'
echo "PASS plugin.json is valid for platform $commit"

step "Backend against the platform's TypeScript SDK"
docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$work/platform/components/sdk-typescript:/sdk" -w /sdk "$node" \
    sh -ec 'npm ci -q --ignore-scripts --no-audit --no-fund && npm run -s build'
cp -r backend "$work/backend"
rm -rf "$work/backend/node_modules"
if [[ -f backend/src/sdk/services.ts ]]; then
    cp "$work/platform/components/sdk-typescript/src/services.ts" "$work/backend/src/sdk/services.ts" || {
        echo "FAIL platform $commit has no SDK file for calls between applications, which this plugin needs"; exit 1; }
fi
cp compat/sdk/authorization.ts "$work/backend/src/sdk-authorization.ts"
cp backend/examples/settings.ts "$work/backend/src/sdk-settings.ts"
if [[ -f web/src/context.ts ]]; then
    cp web/src/context.ts "$work/backend/src/mount-context.ts"
    cp compat/sdk/mount.ts "$work/backend/src/sdk-mount.ts"
fi
docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$work/backend:/src" \
    -v "$work/platform/components/sdk-typescript:/sdk:ro" -w /src "$bun" sh -ec '
    bun install --frozen-lockfile --ignore-scripts >/dev/null
    mkdir -p node_modules/@fuzzypeanut/sdk && cp -r /sdk/package.json /sdk/dist node_modules/@fuzzypeanut/sdk/
    bun run check && bun src/sdk-settings.ts && bun test && bun build src/main.ts --compile --outfile /tmp/fp-plugin-api >/dev/null'
echo "PASS the backend type-checks against the SDK's contract types, builds and passes its unit tests at $commit"

step "Regression tests (tests/compat)"
count=0
for test in tests/compat/*.sh; do
    [[ -e "$test" ]] || continue
    FP_PLATFORM_DIR="$work/platform" FP_PLATFORM_COMMIT="$commit" FP_COMPAT_MODE="$mode" bash "$test"
    echo "PASS $test"
    count=$((count + 1))
done
echo "PASS $count compatibility regression tests"

# Installing the plugin on the pinned platform (Registry admission, provisioning, the controller and a browser) is the
# Release workflow's install job (tests/install.sh), which needs a disposable CI host.
echo
echo "NOT RUN here: installation on the platform (Registry admission, provisioning, controller, browser) runs in the"
echo "        Release workflow's install job (tests/install.sh), against the pinned platform only."
printf '\nCompatibility checks passed against platform %s (%s).\n' "$commit" "$mode"
