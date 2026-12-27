# pi-cursor-provider documentation

## Using the provider

- [README](../README.md): install, log in and pick a model
- [Models](models.md): names, reasoning effort, context windows and pricing
- [Configuration](configuration.md): environment variables
- [Troubleshooting](troubleshooting.md): error messages and debug logs

## Working on the provider

- [Development](DEVELOPMENT.md): checks, live tests and schema generation
- [Architecture](ARCHITECTURE.md): how a request flows, and who owns what
- [Protocol](PROTOCOL.md): updating the Cursor schema
- [Releasing](RELEASING.md): version rules
- [Differences from upstream](upstream-differences.md): history and rationale

## Maintenance board

Start with the [Kanban board](KANBAN.md). It owns task status. The [roadmap](ROADMAP.md) explains sequencing; the [architecture map](ARCHITECTURE.md) describes current code and proposed invariants. The [protocol guide](PROTOCOL.md) covers schema provenance, regeneration and compatibility checks.

## Task files

- [Reliability](tasks/01-reliability/README.md) — request outcomes, retries, session state
- [Protocol](tasks/02-protocol/README.md) — schema provenance and compatibility
- [Testing](tasks/03-testing/README.md) — baseline, fixtures and suite structure
- [Refactoring](tasks/04-refactoring/README.md) — module boundaries and lifecycle ownership
- [Cleanup](tasks/05-cleanup/README.md) — obsolete material, types and packaging
- [Documentation](tasks/06-documentation/README.md) — user and maintainer guides
- [Product](tasks/07-product/README.md) — dogfooding, versioning and releases

## Working agreement

1. Pick a Ready card whose dependencies are complete. Update its status on the board only. Keep one implementation task active per contributor.
2. Read the card and the relevant source. Findings from the initial static review are hypotheses until verified. Record counterexamples rather than forcing a change.
3. Work through the checkboxes. Stay within the stated scope. Add a regression before a behavioral fix where feasible.
4. Move to Review with evidence. Replace the card’s completion placeholder with the date, result, checks run, skipped checks and reason, and change reference if available. Mark Done only when acceptance criteria are met. A documented no-change result is valid for an investigation.
5. For blocked work, note the missing input on the board and who can resolve it. Recheck dependent cards when closing work.

Use synthetic fixtures. Do not commit credentials, private logs or real conversation content. Planning does not authorize implementation.

## Maintainer decisions (2026-12-14)

- Internal product with one maintainer and no external users. Upstream is a reference, not a compatibility target.
- Breaking changes are allowed. Older cards that say "preserve public exports" or "keep existing formats" mean within the change, not for outside consumers. Remove compatibility shims when touching their area.
- Commits of finished, verified work are pre-approved. Pushing and publishing are not.
- Live verification: this project loads the checkout through `.pi/settings.json`, so Pi sessions here exercise the provider (dogfooding). `npm run test:live` is approved. Catalog refreshes stay opt-in.
- Versioning: [RELEASING.md](RELEASING.md).
