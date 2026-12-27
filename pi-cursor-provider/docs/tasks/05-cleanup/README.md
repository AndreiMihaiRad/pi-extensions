# Cleanup

[Board and dependencies](../../KANBAN.md) · [Working agreement](../../README.md)

## CLEAN-01

**Old implementation plan.** `PLAN.md` describes bridge changes now present in `proxy.ts`. No dependencies.

- [x] Compare each planned invariant with code and tests. Link unresolved gaps to REL-01 or a new card.
- [x] Check inbound references and preserve unique rationale before proposing removal. Do not remove unrelated `.pi` workflows.

**Accept:** every still-relevant requirement has a home. Retire the plan only with deletion approval and verify no broken references remain.

Completion: 2026-12-14 · **All six planned changes are implemented and tested. `PLAN.md` was deleted on 2026-12-14 with maintainer approval.**

1. Session-wide registry: `BridgeLifecycle.running`, exposed as `sessionBridges`, cleared at shutdown.
2. Stale kill at spawn returning `staleBridgeKilled`: `lifecycle.replace` retires the old bridge before kill.
3. Identity-guarded deregistration on close: `lifecycle.closed`.
4. Cancel plus 10 s grace kill: `lifecycle.disconnect`/`dispose`, with the timer cleared on close.
5. The new-message path cancels the paused bridge: `lifecycle.dispose` sends `cancelAction`; a dead paused bridge needs no cancel.
6. The stale warning is streamed once.

Items 1–4 were already covered by REL-01/REF-01 tests. Two gaps had no test and now have regressions in `index.test.ts`, using the real HTTP path and passing on current code: a still-running bridge is killed with exactly one warning and the old response gets no new content; a new user message cancels a paused tool turn once without a stale warning. No unresolved gaps, so no new card. The plan's out-of-scope root cause (Pi core request sequencing) and its rationale (defensive spawn-time check, why cancel precedes stdin close, why the grace kill is 10 s) are now in [ARCHITECTURE.md](../../ARCHITECTURE.md#bridge-replacement-rationale). Inbound references are only CLEAN-01 and DOC-04 card text; no code, package file list, README or `.pi` workflow references it. After the approved deletion, only historical card mentions remain; no code, package or workflow references broke. `npm run check`: typecheck + 629/629 (+95 vs TEST-01). No skips.

## CLEAN-02

**Comment and dead-code pass.** `proxy.ts` and `index.ts` contain historical narration and comments restating operations. Depends on REF-05.

- [x] Inspect remaining references, public exports, test seams and dynamic consumers before removing any code.
- [x] Remove redundant narration; retain protocol rationale and lifecycle invariants. Exclude generated sources and unrelated formatting.

**Accept:** review the diff for behavior changes, run typecheck and affected suites, and explain any removed export. No line-count quota.

Completion: 2026-12-14 · Small pass; most narration had already gone in REF-01 to REF-05 and CLEAN-03.

- **Exports inspected:** each `proxy.ts` and `index.ts` export was checked against every source, test and script. All are runtime API used by `index.ts`, re-exports kept since REF-06, or test seams (`__testInternals`, `setBridgeFactoryForTests`, `writeSSEStreamForTests`, `BridgeFactory`, `MAX_PROXY_BODY_BYTES`, the key-derivation helpers). The one exception was `callCursorUnaryRpc`, which had been exported since the initial upstream import but is only called inside `proxy.ts`. That export was removed; the package is private and `index.ts` is the only entry point, so nothing breaks. No other code was removed, and LSP reports no unused declarations.
- **Comments removed or rewritten:** model-cache and startup notes that narrated history ("e.g. Opus 4.8 silently disappear"); a stale retry comment about re-registering client-close listeners (REF-05 made the handler read `activeBridge`); and restatements ("Always unref…", "No retry — remove…", "Discover real models and re-register" ×2, "Mutable bridge references…").
- **Kept:** protocol rationale (Connect framing fallback, HTTP/2 bridge requirement, pre-turn checkpoint snapshot, stall detector, compaction-keeps-checkpoint, context-window scaling example) and lifecycle invariants (listener order, best-effort cleanup, never logging exception details).
- Generated sources and formatting untouched.
- **Checks:** diff reviewed: comments plus one `export` keyword, no behavior change. `npm run check` 710/710. No live run, since nothing reached the wire.

## CLEAN-03

**Type assertions.** `proxy.ts` casts generated messages and result cases through `any`, weakening compiler checks. Depends on REF-04.

- [x] Use generated discriminated unions for known messages. Isolate unknown-field access behind a narrow validated adapter.
- [x] Check malformed and unknown cases with `exec.test.ts`. Do not edit generated TypeScript to silence errors.

**Accept:** known dispatch paths typecheck without broad assertions; any remaining escape hatch has a documented boundary and focused test.

Completion: 2026-12-14 · No `as any` remains outside tests and generated code (16 before: 7 in `proxy.ts`, 9 in `tool-dispatch.ts`).

- **`proxy.ts`:** `processServerMessage` and `handleKvMessage` narrow `msg.message`, `interactionUpdate.message` and `kvMsg.message` through the generated unions. `tokenDetails` and `KvServerMessage.id` are read as declared fields. `sendKvResponse` takes a typed `KvClientMessage["message"]`.
- **`tool-dispatch.ts`:** `handleExecMessage` narrows `execMsg.message` per case, so `request.value` has the generated args type. `sendExecResult<C>` ties the payload type to its result case.
- **Remaining escape hatches (documented):** `emptyExecResult` builds a result for a case chosen at runtime from the schema descriptor, and `sendExecResult` turns its generic case/value pair into the union. Both are a single `as ExecResult`; the 33-row "typed exec replies" table decodes every entry.
- **Latent bug fixed:** the empty-result lookup indexed a plain object, so a request case named after an `Object.prototype` member (`toString`, `constructor`, `__proto__`) would have crashed dispatch. `Object.hasOwn` now guards it. New tests failed on the old code (3/3) and pass now. No current Cursor case has such a name, so there is no user-visible change and no changelog entry.
- **Malformed input:** new tests pin that truncated payloads and wrong wire types fail in `fromBinary` before dispatch; the proxy frame handler logs and drops them.
- Generated TypeScript was not edited. Removed `?? ""` and `?? {}` defaults on proto3 strings and maps, which are never undefined.
- **Checks:** `npm run check` 710/710 (+176 vs TEST-01). LSP clean on the 3 changed files. `git diff --check` clean. Literal wire tests unchanged and passing. Live `--tool` smoke passed for `composer-2.5` and `cursor-grok-4.6`.

## CLEAN-04

**Debug timeline drift.** `scripts/debug-log-timeline.mjs` highlights legacy events such as `conversation.evict` but omits current retry and stall events. Depends on REF-07.

- [x] Compare emitted names and fields with timeline cases. Decide which historical formats remain supported.
- [x] Update text and JSON summaries; add synthetic logs in `scripts.test.ts`. Do not read private logs.

**Accept:** retry and stall events are visible, unknown events do not break output, and any legacy support is explicit.

Completion: 2026-12-14 · **Drift found** by comparing every `debugLog`/`log` name in `proxy.ts` and `conversation-state.ts` with the viewer's cases:

- Three handled events are no longer emitted: `chat.discard_checkpoint` and `chat.no_user_message` were removed with fingerprint validation in `1877187`; `conversation.evict` is gone.
- `http.chat.error` now logs `status` only, so the viewer printed `error="unknown error"`.
- `*.checkpoint_committed` read the removed `stored.checkpointTurnCount`/`sessionScoped` fields and printed `turns=?`.
- Retry, connect-error, stall, no-checkpoint, rejected-exec and exec/cleanup warning events were not shown.

**Decision:** keep reading legacy formats, labeled explicitly. A `LEGACY_EVENTS` list feeds a separate `legacyCounts` JSON field and a "Legacy events (older log format)" text section. Legacy fields are documented in a code comment and still rendered.

**Changes:** in text and JSON, requests now show `retries=[n/max connect]`, `connectErrors`, `STALL_TIMEOUT`, `NO_CHECKPOINT`, `status=`, `execRejected=[…]`, `bridgeClose(retryCount=)` and `checkpointCommitted(bytes, blobs, tokens)`. `exec.unhandled`, `exec.unknownReplied` and `bridge.cleanup_failed` appear under process events. Seven current events were added to the notable counts.

**Behavior change for JSON consumers:** the three legacy names moved from `notableCounts` to `legacyCounts`.

**Tests:** 4 synthetic-log tests in `scripts.test.ts` cover current-event text, current-event JSON, unknown events with malformed/`null`/array/bad-timestamp lines, and legacy formats. All failed before the change. The existing real-proxy-log viewer test in `security.test.ts` still passes. No private logs were read.

`npm run check`: 633/633 (+99 vs TEST-01). `git diff --check` is clean. pi-lens reported only a complexity advisory for the switch-based summarizer.

## CLEAN-05

**Package intent.** `package.json` is private but includes public publishing configuration, and `README.md` suggests publishing is available. No dependencies.

- [x] Check `package.json`, `package-lock.json`, `tsconfig.json`, runtime imports and shipped files. Separate peer, development and runtime requirements.
- [x] Preserve private status. Align scripts and instructions with local installation and packing. Do not publish or opportunistically upgrade dependencies.

**Accept:** document the packaging decision; verify the packed file list and offline registration using `scripts/smoke-package.mjs` in an isolated test environment when approved. Flag missing prerequisites.

Completion: 2026-12-14 · **Decision: private, source-distributed local package, installed from a checkout or a local `npm pack` archive.**

- Removed the contradictory `publishConfig.access: public` and `prepublishOnly` (npm already refuses to publish a private package).
- Added `npm run smoke:package`.
- README now describes packing and archive smoke testing instead of publishing.

Requirements:

- Runtime: only `@bufbuild/protobuf` (with `/wire`, `/wkt` and `/codegenv2` subpaths), declared in `dependencies`.
- Peers: `@earendil-works/pi-ai` and `pi-coding-agent` are type-only imports in `index.ts`, so they stay peers for host compatibility (`>=0.84 <1`) and are pinned 0.85.1 as devDependencies for typecheck, tests and the smoke loader (jiti is resolved from pi-coding-agent).
- Tooling: TypeScript and Vitest are dev-only.
- The `package-lock.json` root matches dependencies, devDependencies, peers and engines; `npm ls` is clean (offline). `tsconfig.json` covers every root module and `proto/`. No upgrades.

Verification:

- The packed list contains all ten runtime modules, including those added by REF-01/02/03/06, plus the catalog, proto, README, CHANGELOG, LICENSE and the three operational scripts.
- `smoke-package.mjs` passed with an empty temp `HOME` both from the checkout and from the unpacked archive (`PI_SMOKE_PACKAGE_ROOT`): 54 models, proxy auth enforced, privacy label preserved, 0 external fetches. Only npm's own cache appeared in `HOME`.
- `npm run check`: typecheck + 629/629.

Prerequisites flagged: the archive smoke needs installed dev dependencies for jiti and a resolvable `@bufbuild/protobuf` (documented). Skipped: `npm publish --dry-run`, to avoid registry contact. CHANGELOG is left to DOC-01/DOC-04.
