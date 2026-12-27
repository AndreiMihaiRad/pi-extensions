# Testing

[Board and dependencies](../../KANBAN.md) · [Working agreement](../../README.md)

## TEST-01

**Offline baseline.** The initial review was static; no passing baseline has been established. No dependencies.

- [x] Record revision, Node and package manager versions, dependency availability and existing working-tree changes. Review scripts in `package.json` before running.
- [x] With execution approval, run `npm run check`. Record typecheck, suite totals, failures, skips and duration. If typecheck prevents Vitest running, report that explicitly. No installs, live smoke or model refresh in this card.

**Accept:** a reproducible baseline distinguishes existing failures from regressions. Missing prerequisites are blockers, not passing checks.

Completion: 2026-12-14 · `main` at `4ebc8d9ad4617d9a87dbe94a4a7a6faca1fd1ccb`, Node v26.15.0, npm 12.2.3. Local tsc, Vitest, protobuf and Pi packages present. Reviewed scripts; `npm run check` passed (`tsc --noEmit`, Vitest 4.1.3: 8/8 files, 534/534 tests, 0 failed, 0 skipped, 738 ms Vitest duration). No install, live smoke or refresh by scope. Pre-existing modifications: `.pi/APPEND_SYSTEM.md`, `.pi/prompts/{build,debug,review}.md`, `.pi/settings.json`, `.pi/skills/cursor-provider/SKILL.md`; untracked `.pi/npm/`, `.pi/prompts/{next,plan}.md`, `docs/`. Documentation only.

## TEST-02

**Lifecycle harness.** `security.test.ts` tests late callbacks after shutdown, which differs from replacement on a running proxy. Depends on TEST-01.

- [x] Reuse controlled bridges from `security.test.ts` and `index.test.ts`. Add deterministic controls for header status, chunk delivery, close ordering and outgoing request capture where missing.
- [x] Prove that two attempts can be driven independently. Keep behavior-specific failing assertions with their fixes; no production redesign.

**Accept:** focused suites repeat without timing sleeps, real upstream calls or leaked timers. Cover normal completion and explicit disposal as controls.

Completion: 2026-12-14 · `security.test.ts` ControlledBridge now supports independent status, split chunks, successful/error end and typed write capture. New fake-timer test drives failure, delayed close and retry, decodes outgoing Run, verifies single completion and zero pending timers. Existing shutdown tests cover disposal. `npm test -- security.test.ts index.test.ts` passed twice (160 each); `npm run check` passed typecheck and 535/535 in 8 files (+1 vs TEST-01). No skips; live checks excluded by scope.

## TEST-03

**Wire fixtures.** Tests built solely with current generated types can miss field drift. Depends on RPC-01 and TEST-01.

- [x] Add small synthetic wire cases in `exec.test.ts`, `bridge.test.ts` and `errors.test.ts` as appropriate. Annotate expected numbers with reference versions.
- [x] Include asymmetric mappings, unknown fields, split Connect frames, normal end and error end. Keep expected bytes independent of the encoder under test.

**Accept:** fixtures exercise incoming decode and outgoing serialization, distinguish known from unknown cases and flag an intentionally mismatched tag in a local negative control. No real logs or prompts.

Completion: 2026-12-14 · `exec.test.ts` checks literal request/reply bytes for 52→55 and 60→57, generated 11 vs mismatched 12 and unknown 99. `bridge.test.ts` covers every split of data + normal end and `errors.test.ts` a split error end through the parser test seam. Local references only (RPC-01); no upstream claim. Focused 44 passed; `npm run check` typecheck + 577/577 (+43); diff check clean. No skips; live tests excluded.

## TEST-04

**Suite organization.** `index.test.ts` spans model routing, replay and process lifecycle; `security.test.ts` also covers retries. Depends on REF-05 and REF-06.

- [x] Move suites by responsibility; consolidate shared synthetic helpers without sharing mutable state. Update `.pi/skills/cursor-provider/SKILL.md` and `tsconfig.json` if paths change.
- [x] Compare test names and counts before and after. Preserve assertions; do not remove tests just to reduce size.

**Accept:** each moved suite passes alone and together, typecheck includes moved files, and any count difference is explained.

Completion: 2026-12-14 · Suites moved verbatim by responsibility; 9 test files became 12.

| File | Lines | Tests | Contents |
|---|---|---|---|
| `index.test.ts` | 2,967 → 659 | 56 | Model presentation and routing (`parseModelId` … `resolveModelId`) |
| `conversation.test.ts` (new) | 890 | 36 | Session keys, session cleanup and its hook wiring, turn reconstruction, `commitConversation`, blob retention, fork, `parseMessages` |
| `proxy-integration.test.ts` (new) | 1,228 | 42 | Proxy integration (session handling), paired response matrix, hang fixes, process exit |
| `security.test.ts` | 919 → 471 | 52 | Ingress security, bounded bodies, debug logs |
| `stream-lifecycle.test.ts` (new) | 508 | 33 | Shutdown lifecycle, replay safety, bridge process failures, with their `ControlledBridge` harness |
| `test-helpers.ts` (new) | 267 | — | Turn fixtures, `decodeRunRequest`, Connect framing helpers, `FakeBridge`, server-message builders, `postChatCompletion` |

- **Shared helpers:** `test-helpers.ts` holds only pure functions and the `FakeBridge` class; each test creates its own instances.
- **Per-file state:** each file keeps its own `afterEach` cleanup. `stream-lifecycle.test.ts` copies the security file's default bridge factory and env stub, but not its counters or temp dir, which it never read.
- **Imports:** pruned mechanically and checked with `tsc --noUnusedLocals` on every split file.
- **Config:** `tsconfig.json` already includes `*.ts`, so it is unchanged. `test-helpers.ts` is not in `package.json` `files`.
- **Before and after:** `vitest list --json` gives 710 → 710 tests with identical names. `expect(` call sites 559 → 559. Every new or reduced file passes alone (56, 36, 42, 52, 33) and together (`npm run check` 710/710, 12 files). No count difference.
- **Docs:** SKILL.md test map and `docs/ARCHITECTURE.md` updated; the replacement, warning, paused-turn and grace-timer tests named there were verified in their new files.
