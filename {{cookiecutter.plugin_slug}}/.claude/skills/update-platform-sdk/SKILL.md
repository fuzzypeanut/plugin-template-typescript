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
| Manifest schema | `contracts/plugin-manifest.schema.json`, recorded in `contracts/README.md` |
| DB provisioning copy | `tests/fixtures/provision-db.sh` (from `components/deploy/helm/fuzzypeanut/provision-db.sh`) |
| Mount contract mirror | `web/src/context.ts` (from `components/sdk-typescript/src/index.ts`, `MountContext`) |
| Contract links | `AGENTS.md` section 2 and the commit it names |

## Steps

1. Pick the new commit `NEW` of github.com/fuzzypeanut/fuzzypeanut (a release tag when one exists). Read the
   changes to the contracts above between the old and new commit; note anything that affects this plugin.
2. Compare the Authorization check request and response at `NEW` with `platformAuthority` and
   `AuthorizationCheck` in `backend/src/auth.ts`, and with `tests/fixtures/authorization.py`. Adapt all three.
3. Replace the vendored files with the upstream bytes at `NEW` (download the raw files; do not edit them),
   and update `contracts/README.md`, `tests/fixtures/provision-db.sh`'s header comment, and the commit in
   `AGENTS.md`.
4. Reconcile `web/src/context.ts` with upstream `MountContext`.
5. Adapt code to any contract change. Update `plugin.json` `sdks` ranges if the SDK version moved.
6. `bash tools/licenses.sh`, then `bash tests/run.sh`.

## Switching to published packages

When `@fuzzypeanut/sdk` is on npm: adopt its mount types in `web/` instead of `context.ts`, pinned exactly.
If it gains a server-side Authorization client that runs on Bun, consider replacing `platformAuthority` with
it (`bash tools/bun.sh add --exact @fuzzypeanut/sdk`). Remove the "not yet published" note in `AGENTS.md`
section 16.
