#!/usr/bin/env bash
# Regenerate THIRD_PARTY_LICENSES.md and enforce the license policy. Runs Bun and Python in pinned containers.
# Downloads npm package metadata and the pinned runtime base image; sends nothing else.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
bun=oven/bun@sha256:3dddea58e1f8f2240eca906b023fedb944f9a8352515a35309fd0c879fe00aaa
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
base=$(sed -n 's/^FROM \(gcr\.io\/distroless\/[^ ]*\) AS runtime$/\1/p' Dockerfile)
work=$(mktemp -d)
trap 'docker run --rm --network none -v "$work:/work" --entrypoint sh "$python" -c "rm -rf /work/*"; rm -rf "$work"' EXIT
chmod 777 "$work"
# Backend packages that ship: a production install holds exactly the dependencies `bun build --compile` bundles.
mkdir "$work/backend"
cp backend/package.json backend/bun.lock "$work/backend/"
docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$work/backend:/src" -w /src "$bun" sh -ec '
bun install --production --frozen-lockfile --ignore-scripts >/dev/null
bun -e "
const glob = new Bun.Glob(\"**/node_modules/**/package.json\");
const seen = new Map();
for (const path of glob.scanSync({ cwd: \".\", dot: true })) {
  const parts = path.split(\"/\");
  const scoped = parts.at(-3)?.startsWith(\"@\");
  if (parts.at(scoped ? -4 : -3) !== \"node_modules\") continue;
  const pkg = await Bun.file(path).json();
  if (pkg.name && pkg.version) seen.set(pkg.name + \"@\" + pkg.version, { ecosystem: \"npm (backend)\", name: pkg.name, version: pkg.version, license: typeof pkg.license === \"string\" ? pkg.license : \"\" });
}
console.log(JSON.stringify([...seen.values()].sort((a, b) => a.name.localeCompare(b.name))));
" >/src/shipped.json'
# Debian packages present in the runtime base image.
docker pull -q "$base" >/dev/null
container=$(docker create "$base" /none)
docker cp "$container:/var/lib/dpkg/status.d" "$work/status.d" >/dev/null
docker rm "$container" >/dev/null
docker run --rm --network none --user "$(id -u):$(id -g)" -v "$PWD:/src" -v "$work:/work:ro" "$python" \
    python -B /src/tools/licenses.py /work/backend/shipped.json /work/status.d
