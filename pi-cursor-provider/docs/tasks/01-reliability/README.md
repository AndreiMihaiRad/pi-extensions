# Reliability

[Board and dependencies](../../KANBAN.md) · [Architecture](../../ARCHITECTURE.md)

## REL-01

**Same-session replacement.** `proxy.ts` → `startBridge` kills the old process without the disposal marker used by session shutdown. A late callback could retry or overwrite newer state. Depends on TEST-02.

- [x] In `security.test.ts`, start B over A without shutting down the proxy; deliver A's late checkpoint and failing close.
- [x] Invalidate A before termination and guard state changes and registry removal by owner. Keep the change local; defer registry redesign.

**Accept:** B remains live and owns its state; A neither retries nor deletes B. Repeat with B paused for a tool and with another session running.

Completion: 2026-12-14 · Both new replacement cases failed before the fix (stale checkpoint replaced initial state). `proxy.ts` retires the old owner before kill and checks callback and cleanup identity. `security.test.ts` drives real startBridge with controlled children, paused/running B, concurrent session and late disconnect. Required diagnostics: replaced 16 silent catches with explicit decoder fallbacks or best-effort cleanup diagnostics (operation only). Focused security/index: 162 passed; `npm run check`: typecheck and 537/537 passed (+3 vs baseline); diff whitespace clean. No skips; live calls excluded.

## REL-02

**HTTP failures.** `h2-bridge.mjs` reports status separately from process exit. `proxy.ts` can receive a normal exit for a failed request. Depends on TEST-02.

- [x] Trace header and exit ordering in `bridge.test.ts`; simulate non-2xx with JSON and empty bodies.
- [x] Make upstream failure explicit in both chat response modes. Keep unary discovery fallback policy unchanged.

**Accept:** synthetic 401, 429 and 503 cannot become successful chat completions. Test both modes and a valid 200 control without live traffic.

Completion: 2026-12-14 · Six failures reproduced in `index.test.ts` with clean child exit (401/503 JSON, 429 empty, both modes); both 200 controls passed. `h2-bridge.mjs` withholds HTTP error bodies for chat only. `proxy.ts` drains headers through close and emits upstream SSE error or JSON 502. Kept nonzero-exit retry after a focused regression caught early termination. `bridge.test.ts` checks loopback status and empty stdout; `security.test.ts` covers headers after exit. Focused 176 passed, `npm run check` typecheck + 549/549 (+15), diff check clean. No skips; no live tests by scope.

## REL-03

**Premature EOF.** `proxy.ts` currently has success paths on zero exit independent of Connect termination. Depends on REL-02.

- [x] Distinguish complete end frames, partial envelopes, unexpected EOF and intentional tool pauses. Check child stdout draining in `h2-bridge.mjs`.
- [x] Add `index.test.ts` cases for zero-byte EOF, partial frame, text then EOF, valid empty end frame and tool pause. Do not change valid terminator formats.

**Accept:** incomplete responses never report successful stop; valid responses finish once. Already visible content is not replayed.

Completion: 2026-12-14 · `index.test.ts` reproduced eight false successes (empty, partial header/payload, visible text × both modes). Empty end controls passed. `proxy.ts` now requires Connect end for normal success, ignores trailing frames and preserves intentional tool pauses. Updated success fixtures to send end frames. `h2-bridge.mjs` queues pipe flush callbacks instead of sleeping; `bridge.test.ts` checks final bytes. Focused index/bridge/security: 186 passed; `npm run check`: typecheck + 559/559 (+25), diff check clean. No skips; live checks out of scope.

## REL-04

**Retry limit.** `proxy.ts` uses `parseInt(...) || 2`, which replaces zero with two. Depends on TEST-01.

- [x] Define explicit handling of missing, malformed, negative and zero values; document the supported range in `README.md`.
- [x] Exercise parsing and bridge attempt counts with synthetic inputs in `security.test.ts`. Do not silently redefine the archive threshold.

**Accept:** zero causes no retry; unset uses two; one permits at most one retry; invalid values follow documented behavior.

Completion: 2026-12-14 · Six red cases with original parser. `proxy.ts` accepts safe nonnegative decimal integers, defaults other inputs to two. `README.md` documents range; archive policy untouched. `security.test.ts` exercises synthetic crash counts and zero Connect retries. Focused 78 passed; `npm run check` typecheck + 569/569 (+35), diff check clean. No skips; live checks excluded.

## REL-05

**Checkpoint replay.** In `proxy.ts` a null pre-turn snapshot can fall back to a checkpoint from the failed attempt. Depends on TEST-02.

- [x] Capture retry request bytes in `security.test.ts` for first and later turns after an intermediate checkpoint.
- [x] Separate retry input from saved progress. Preserve disconnect recovery and tool continuation behavior.

**Accept:** decoded retry requests contain the intended pre-turn history and current user action exactly once. No retry follows visible text, reasoning or tool output.

Completion: 2026-12-14 · `security.test.ts` decoded a partial checkpoint on first-turn retry and a missing selected-context blob on later retry. `proxy.ts` now uses the pre-turn snapshot even when null, serves rebuilt blobs, and retains progress for disconnect recovery. Verified one user action and expected turn references; no replay after text, reasoning or tool output. Security/index including continuations: 194 passed. `npm run check` typecheck + 572/572 (+38), diff check clean. No skips; live checks excluded.

## REL-06

**Blob retention investigation.** `buildCursorRequest` copies the existing map; archiving old turns does not itself remove retained blob entries. Depends on TEST-01.

- [x] Measure entry count and unique byte totals before and after archiving using synthetic text, tools and images in `index.test.ts` or a focused fixture.
- [x] Compare retention after session cleanup. Document checkpoint references and propose follow-up only if justified. No eviction in this task.

**Accept:** report fixture sizes, repeatable measurements, cleanup outcome and a keep/change decision. Verify archived conversations still reconstruct.

Completion: 2026-12-14 · **Keep; no code change.** The `index.test.ts` suite "blob retention across archiving and cleanup" uses 30 synthetic turns (200-char questions, 400-char answers, 10 tool calls with 1 KiB results, 3 inline 16 KiB images) and default threshold 20. It walks blob references generically from the encoded state and action. Measurements are pinned, and identical on a second run:

- 20-turn rebuild: 68 entries / 56,731 B, all active.
- After archiving the 30-turn checkpoint: 103 / 94,316 B. Active: 70 / 66,000 B (20 turns, roots, archive). Archived-only: 33 / 28,316 B. Unreferenced: 0. Archiving adds one summary blob and frees nothing.
- Re-archiving the archived checkpoint is stable (103 / 94,316 B).
- A changed system prompt adds 2 root blobs (105 / 94,394 B). The old roots stay reachable through older user messages.

Archived turn blobs remain referenced by `ConversationSummaryArchive.summarizedMessages`. Whether Cursor dereferences them is unverified (RPC-02 blocked), so evicting them could break blob requests. Per-request maps copy references, not bytes; only the two root blobs are re-encoded with equal content. Reconstruction verified: the archive covers turns 1–10 (`windowTail` 10, IDs match the checkpoint, transcript includes user text and tool names), turns 11–30 decode with their image intact, and every summarized ID resolves. Cleanup: `cleanupSessionState` drops only that session's store, and `cleanupAllSessionState` drops all of them. Retention grows linearly with session content and is bounded by session lifetime. No follow-up justified unless RPC-02 establishes that archived turn blobs are never fetched. `npm run check`: typecheck + 606/606 (+72 vs TEST-01, +3 vs REF-02). No skips; offline only.

## REL-07

**False stale-bridge warning after a completed turn.** Once a streaming turn's complete end frame arrives, the response finishes and `bridge.end()` is called. The session still owns that bridge until its child process closes. A follow-up request in that window makes `startBridge` → `lifecycle.replace` kill it and prepend "⚠ A previous request for this session was still running…", even though the turn was finished. Found live during RPC-06 (back-to-back turns in one session). Depends on REF-05.

- [x] Add a regression test: a completed turn whose bridge has not closed yet, followed by a new request, must produce no warning, while the still-running case keeps exactly one.
- [x] Mark a bridge finished once its complete end frame arrives. Replacing a finished bridge still retires it, but does not warn. Keep the kill and the superseded-callback isolation.

**Accept:** no warning after a completed turn; a genuinely running bridge is still replaced with one warning; the checkpoint from the finished turn is still used by the next request.

Completion: 2026-12-14 · `BridgeLifecycle.finish(bridge)` records a bridge whose Connect end frame arrived. `attachAttemptFrames` calls it unless the end error is retryable, since a transparent retry may still replay that turn. `replace` still retires and kills a finished bridge but returns false, so `startBridge` neither warns nor logs "Stale bridge detected".

- **Test first:** `proxy-integration.test.ts` "a completed turn whose bridge has not closed yet is replaced without a warning". The first fake child ignores `end()`, so its close is pending. The second request must contain no warning and must kill the first child, and its run request must replay the first turn's checkpoint (`agentType: "turn-0"`). It failed on the old code and passes now; reverting `replace` to always return true fails it again.
- **Unchanged:** the existing "kills a still-running bridge … warns once" test passes unchanged.
- **Streaming only:** buffered responses are written only after close, so they cannot leave this window; the planned buffered variant was dropped for that reason.
- **Live:** a temporary back-to-back script (two turns in one session, no pause) gave `composer-2.5` and `cursor-grok-4.6` ok with no warning and no stale log. RPC-06's identical scenario warned on both. `--tool` smoke still passes for both. The script was removed.
- **Checks:** `npm run check` 711/711 (+177 vs TEST-01). `ARCHITECTURE.md` replacement trace and CHANGELOG (Fixed) updated.
