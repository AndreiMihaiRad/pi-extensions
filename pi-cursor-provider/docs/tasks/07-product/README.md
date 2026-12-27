# Product

[Board and dependencies](../../KANBAN.md) · [Working agreement](../../README.md)

## PROD-01

**Dogfood the provider in this project.** Live verification needed explicit opt-in, and nothing exercised the working tree in real sessions. No dependencies.

- [x] Load the checkout from `.pi/settings.json` without registering the provider twice next to the user-level install of the same path.
- [x] Verify discovery, a plain reply and a tool round trip through the checkout. Record the policy in the project instructions and the working agreement.

**Accept:** Pi sessions started in this repository use the working tree; models are listed once; a live reply and a tool call succeed.

Completion: 2026-12-14 · `.pi/settings.json` declares `".."` first. `pi list` resolves it to the repository root, the same absolute path as the user-level entry. Pi identifies local packages by resolved path, so the project entry replaces the user entry. `pi --list-models cursor` lists 39 models with 0 duplicate IDs. Live through the checkout: `pi -p --no-session --provider cursor --model composer-2.5` replied `dogfood-ok` in 3.7 s, and a bash tool call returned `tool-ok`. Standing decisions are recorded in `.pi/APPEND_SYSTEM.md`, `.pi/prompts/build.md` and `docs/README.md`: commits pre-approved, dogfooding and `npm run test:live` approved, breaking changes allowed. Catalog refreshes and pushes stay opt-in. No code change.

## PROD-02

**Version as a new product.** The package still carried the upstream name and version line (0.7.1), and upstream `v0.1.x` tags would collide with a restart. No dependencies.

- [x] Rename to `pi-cursor-provider`, set 0.1.0, restart `CHANGELOG.md` in Keep a Changelog format and move pre-0.1.0 history to `docs/upstream-changelog.md`.
- [x] Document the version policy and release steps in `docs/RELEASING.md`. Move upstream tags under `upstream/` and tag the release `v0.1.0`.

**Accept:** `package.json`, the lockfile, the changelog and the tag agree on 0.1.0; the release commit passes `npm run check` on a clean tree; the dogfood session still loads.

Completion: 2026-12-14 · Package renamed and versioned 0.1.0 in `package.json` and `package-lock.json`; author and LICENSE copyright updated, original notice retained. `CHANGELOG.md` restarts with `[Unreleased]` and `[0.1.0] - 2026-12-14`; the previous Unreleased notes became the 0.1.0 "Since the 0.7.1 fork" section and 0.7.1 and earlier moved verbatim to `docs/upstream-changelog.md`. README banner, install and development sections describe the product and dogfooding. Verification in the release commit message and below the tag.
