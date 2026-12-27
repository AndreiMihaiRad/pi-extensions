# Versioning and releases

[Guide](README.md) · [Changelog](../CHANGELOG.md)

`pi-cursor-provider` is an internal product. It is versioned with [Semantic Versioning](https://semver.org/spec/v2.0.0.html), starting at 0.1.0 on 2026-12-14. It is never published; a release is a tagged commit that Pi loads from the checkout.

## Version numbers

While the major version is 0:

- **Minor** (0.x.0): any breaking change, such as removed or renamed exports, configuration variables, model IDs, log formats or changed defaults. Also used for significant new features.
- **Patch** (0.x.y): fixes and backwards-compatible additions.

Move to 1.0.0 once the protocol chain (RPC-03, RPC-04) has landed and the provider has run as the daily driver without known stalls.

## Changelog

Every user-visible change adds a line under `## [Unreleased]` in `CHANGELOG.md` in the same commit. Use the Keep a Changelog groups: Added, Changed, Deprecated, Removed, Fixed, Security. Mark breaking changes with **Breaking:**. Internal refactors without visible effect do not need an entry.

## Cutting a release

1. Confirm `npm run check` passes on a clean tree and the dogfood session in this repository works (`pi -p --no-session --provider cursor --model composer-2.5 "Reply with exactly: ok"`).
2. Choose the version from the Unreleased entries and commit all other work.
3. From the repository root, run `npm run release -- pi-cursor-provider X.Y.Z` (or `patch`, `minor`, `major`). It repeats the check, dates the changelog, sets the version, commits as `release: pi-cursor-provider vX.Y.Z` and creates the annotated tag. It does not push.

Pi shows changelog entries newer than the last seen version after a version increase, so the heading format matters.

## Tags

Tags are named `pi-cursor-provider-vX.Y.Z`, because this repository holds several packages. Versions up to 0.2.2 predate this scheme and used plain `vX.Y.Z` tags. The upstream project's tags are kept under `upstream/` (for example `upstream/v0.3.1`) so they cannot collide with the product's version line.
