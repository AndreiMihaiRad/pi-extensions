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
2. Choose the version from the Unreleased entries. Rename `## [Unreleased]` to `## [X.Y.Z] - YYYY-MM-DD` and add a new empty `## [Unreleased]` above it.
3. Set `version` in `package.json` and `package-lock.json` (`npm version X.Y.Z --no-git-tag-version`).
4. Commit as `release: vX.Y.Z` and create an annotated tag: `git tag -a vX.Y.Z -m "vX.Y.Z"`.

Pi shows changelog entries newer than the last seen version after a version increase, so the heading format matters.

## Tags

`vX.Y.Z` tags belong to this product. The upstream project's tags are kept under `upstream/` (for example `upstream/v0.3.1`) so they cannot collide with the product's version line.
