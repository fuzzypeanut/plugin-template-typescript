---
name: update-platform-sdk
description: Move the plugin to a newer FuzzyPeanut platform commit or to published SDK packages, updating vendored contracts, test fixtures copied from the platform, lockfiles and the license inventory together. Use when the platform changes a contract this plugin uses or when the SDKs become available on npm.
---

# Update the platform SDK and contracts

Everything taken from the platform repository moves together, pinned to one commit.

## Pinned items

| Item | Where |
| --- | --- |
| Authorization client | `platformAuthority` in `backend/src/auth.ts` (implements `contracts/authorization/v1.openapi.json`) |
| Suite manifest | `compat/suite.json` (`platform.commit`, the same commit) |
| Manifest schema | `contracts/plugin-manifest.schema.json`, recorded in `contracts/README.md` |
| Interface contracts | `contracts/fp.*.openapi.json`, if the plugin provides or uses an interface (from `contracts/services/`). The Registry accepts only the published bytes. |
| SDK file for calls between applications | `backend/src/sdk/services.ts`, if the plugin provides or uses an interface (from `components/sdk-typescript/src/services.ts`), recorded with its SHA-256 in `backend/src/sdk/README.md` |
| DB provisioning copy | `tests/fixtures/provision-db.sh` (from `components/deploy/helm/fuzzypeanut/provision-db.sh`) |
| Mount contract mirror | `web/src/context.ts` (from `components/sdk-typescript/src/index.ts`, `MountContext`) |
| Contract links | `AGENTS.md` section 2 and the commit it names |

## Steps

1. Pick the new commit `NEW` of github.com/fuzzypeanut/fuzzypeanut (a release tag when one exists). Read the
   changes to the contracts above between the old and new commit; note anything that affects this plugin.
2. Compare the Authorization check request and response at `NEW` with `platformAuthority` and
   `AuthorizationCheck` in `backend/src/auth.ts`, and with `tests/fixtures/authorization.py`. Adapt all three.
3. Replace the vendored files with the upstream bytes at `NEW` (download the raw files; do not edit them),
   and update `contracts/README.md`, `backend/src/sdk/README.md` (commit and SHA-256),
   `tests/fixtures/provision-db.sh`'s header comment, and the commit in `AGENTS.md`.
4. Reconcile `web/src/context.ts` with upstream `MountContext` (an application; a provider has no `web/`).
5. Adapt code to any contract change. Update `plugin.json` `sdks` ranges if the SDK version moved.
6. Set `compat/suite.json` `platform.commit` to `NEW`.
7. `bash tools/licenses.sh`, then `bash tests/run.sh` and `bash tests/compat.sh`. If the weekly latest-platform
   run found the incompatibility that prompted this update, add its regression test under `tests/compat/`
   first (see `compat/README.md`).
   `tests/compat.sh` also type-checks `AuthorizationCheck` and `MountContext` against the SDK at the
   commit under test (`compat/sdk/`), so steps 2 and 4 fail loudly when they are missed.

## Switching to published packages

When `@fuzzypeanut/sdk` is on npm: adopt its mount types in `web/` instead of `context.ts`, pinned exactly.
If it gains a server-side Authorization client that runs on Bun, consider replacing `platformAuthority` with
it (`bash tools/bun.sh add --exact @fuzzypeanut/sdk`). Import `@fuzzypeanut/sdk/services` instead of `backend/src/sdk/`, and
delete that directory with its lines in `tools/licenses.py` and `tests/compat.sh`. Remove the "not yet published" note in `AGENTS.md`
section 16.
