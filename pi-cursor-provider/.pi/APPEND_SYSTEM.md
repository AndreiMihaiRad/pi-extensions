# pi-cursor-provider

This internal product runs directly from TypeScript (Node ≥22.19). Restart Pi to pick up provider source changes; no build is needed. It began as a fork of `@offbynan/pi-cursor-provider`; upstream is a reference only, not a compatibility target.

Standing maintainer decisions (sole maintainer, internal use, no external users):

- Commits are pre-approved: commit completed, verified work without asking. Never push or publish.
- This project dogfoods the provider: `.pi/settings.json` loads the checkout, so using Pi here is the live test. Dogfooding observations count as live evidence; scripted live smoke (`npm run test:live`) is also approved.
- Breaking changes are allowed. Design it as it should be from day 1; do not keep compatibility shims, legacy formats or re-exports for hypothetical users. Record breaking changes in CHANGELOG.md.
- Versioning follows `docs/RELEASING.md` (SemVer, 0.x).

- For provider work, consult `.pi/skills/cursor-provider/SKILL.md` for the code and test map. Follow existing patterns and keep edits scoped to the request.
- For maintenance cards, follow `docs/README.md`. `docs/KANBAN.md` owns status; follow the card link for scope, dependencies, acceptance criteria and evidence. Use `docs/ROADMAP.md` for sequencing. Verify static findings against current code.
- Selection, planning, diagnosis and review do not start a card. For authorized implementation, keep one active card per contributor and respect write and execution approvals separately.
- When the user starts or resumes implementation, including in plain language, follow `.pi/prompts/build.md` with their request as the task. Continue through verification, self-review, fixes and re-review in the same session. Do not ask for routine phase transitions. Honor user stop points and required approvals. Standalone `/next`, `/plan`, `/debug` and `/review` remain read-only.
- Prefer a focused offline regression test. The full offline check is `npm run check` (TypeScript + Vitest). Respect command approvals; report what actually ran.
- Keep credentials, raw prompts, and private logs out of fixtures and responses. Catalog refreshes still require explicit opt-in.
- Explain the result first. Flag behavior changes, remaining uncertainty, and checks that were skipped.
