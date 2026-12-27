# Refactoring

[Board and dependencies](../../KANBAN.md) · [Architecture](../../ARCHITECTURE.md)

For every extraction, preserve public imports and include new runtime files in `package.json`. Confirm TypeScript coverage and offline package loading. Proposed module names are suggestions, not required abstractions.

## REF-01

**Bridge ownership.** `proxy.ts` tracks active, paused and disposed bridges plus separate timer maps. Depends on REL-01, REL-03 and REL-05.

- [x] Consolidate ownership checks, timers and idempotent disposal behind a small bridge lifecycle module.
- [x] Route replacement, session cleanup and shutdown through it. Keep retry policy unchanged.

**Accept:** `security.test.ts` and `index.test.ts` cover replacement, repeated cleanup, pause/resume and shutdown without leaked timers or stale state writes.

Completion: 2026-12-14 · New `bridge-lifecycle.ts` owns running and paused maps, heartbeats, grace-kill deadlines, disposed/ending markers and best-effort cancel/end/kill. `proxy.ts` routes registration, replacement, ownership checks, tool pause/claim, close, stream disconnect, non-stream interrupt, session cleanup and shutdown through it. Retry policy is unchanged; `__testInternals` maps and public exports match HEAD. Added characterization tests (pass before and after): repeated session cleanup (one cancel/end, one grace kill, no timers), stream disconnect recovers the final checkpoint and clears the grace timer, and non-stream disconnect cancels once and releases ownership. Existing tests cover replacement (paused/running), pause/resume and shutdown. Cleared mandatory pi-lens blockers in touched `proxy.ts` with behavior-preserving rewrites. Focused security/index/extension: 212 passed. `npm run check`: typecheck + 582/582 (+48 vs TEST-01, +3 vs 579 checkpoint). `npm pack --dry-run` includes `bridge-lifecycle.ts`; the packed tree loads offline through pi's jiti loader. Diff check clean. No skips; live checks excluded.

## REF-02

**Connect framing.** Local process messages and upstream Connect frames have different formats. Depends on REL-03 and TEST-03.

- [x] Extract frame encoding, incremental parsing and finalization from `proxy.ts` into a focused module. Keep child IPC explicitly separate.
- [x] Test split headers, split payloads, coalesced frames, end flags and incomplete input in `bridge.test.ts` or a dedicated suite. No transport replacement.

**Accept:** golden bytes and message ordering remain unchanged; EOF classification matches REL-03.

Completion: 2026-12-14 · New `connect-frames.ts` holds the Connect encoder, incremental stream parser with end-frame finalization, unary body decoder and the REL-03 `prematureEOF` classification. The code moved verbatim apart from named flag constants. The child stdin envelope (`lpEncode`) stays in `proxy.ts`, and the module header documents the split. Dedicated `connect-frames.test.ts` (21 tests, literal bytes, no production encoder in expectations) covers golden encodings, every split point, byte-at-a-time vs coalesced input, end-frame finalization with trailing and later input ignored, combined flag bits, incomplete input (empty, partial header, partial payload, data without end), unary decoding and offsets. Existing `bridge.test.ts`, `errors.test.ts` and `index.test.ts` EOF/HTTP matrices pass unchanged. `__testInternals.createConnectFrameParser` and public exports match HEAD. `npm run check`: typecheck + 603/603 (+69 vs TEST-01, +21 vs REF-01). `package.json` lists the module; the packed tree loads offline through pi's jiti, and failed to load before the file-list entry was added. Diff check clean. No skips; no transport changes or live checks.

## REF-03

**Conversation state.** `proxy.ts` combines parsing, reconstruction, archiving and checkpoint updates. Depends on REL-05 and REL-06.

- [x] Separate pure turn and blob construction from mutable session commits. Share checkpoint and token updates between response modes.
- [x] Verify text, image, tool, archived and missing-blob cases in `index.test.ts`. Do not introduce eviction without separate evidence and approval.

**Accept:** equivalent inputs reconstruct equivalent wire content; retry snapshots and compaction behavior survive extraction.

Completion: 2026-12-14 · New `conversation-state.ts` holds the parsed-turn and `StoredConversation` types, MCP argument encoding, blob/turn/user-message construction, archiving and `buildCursorRequest`, with an injected log callback and no session access. A unified diff against the pre-extraction block shows only the log injection, so equivalent inputs produce equivalent wire content. `proxy.ts` keeps a same-signature `buildCursorRequest` wrapper that emits the same debug events, and re-exports all moved public types; a compile-time import check passed. `commitConversation` is now the single writer for checkpoint, blob, context-window and token progress at all four sites (stream checkpoint/close, buffered checkpoint/close). Each site keeps its current fields; buffered checkpoints still commit tokens only at close. Debug-only difference: `*.checkpoint_committed` now logs after the token update. New `index.test.ts` cases: inline history and current images with MIME types, tool-error MCP results, a missing old turn blob preventing archiving without mutating the input store, and commit semantics (merge, null checkpoint, non-positive tokens). Text, tool and archived reconstruction come from existing and REL-06 tests. Retry-snapshot tests in `security.test.ts` pass. No eviction. Removed 17 proto imports the move left unused in `proxy.ts` and 2 pre-existing unused test imports flagged by pi-lens. `npm run check`: typecheck + 611/611 (+77 vs TEST-01, +5 vs REL-06). The packed tree, with `conversation-state.ts` in `package.json`, loads offline through pi's jiti. Diff check clean. No skips; offline only.

## REF-04

**Tool dispatch.** Exec protocol translation and HTTP response policy currently share `proxy.ts`. Depends on RPC-04.

- [x] Move exec decoding, typed replies and fallback mapping behind an explicit pending-tool callback.
- [x] Keep the HTTP pause/resume decision outside this module. Do not change supported operations.

**Accept:** `exec.test.ts` verifies wire replies; `index.test.ts` confirms tool arguments, correlation IDs and resume behavior are unchanged.

Completion: 2026-12-14 · New `tool-dispatch.ts` (494 lines) holds the exec protocol; `proxy.ts` drops from 3,033 to 2,549 lines.

- **Moved verbatim:** `handleExecMessage` with the native-tool rejections, request-context reply, `EMPTY_EXEC_RESULTS` and unknown-field handling, plus `buildMcpToolDefinitions`, `decodeMcpArgsMap` and `PendingExec`. A text diff against the extracted original shows only the intended edits.
- **Explicit callback:** `handleExecMessage(execMsg, { mcpTools, sendFrame, onMcpExec, log })`. MCP tool calls reach the caller only through `onMcpExec`, and logging is injected (proxy passes `debugLog`).
- **Typed MCP replies moved in too:** the resume path and the non-streaming rejection built `McpResult` frames inline. They now call `mcpToolResultFrame` and `mcpToolErrorFrame`, which share one `execResultFrame` encoder with the other exec replies. A scratch script running `HEAD:proxy.ts`'s inline code verbatim produced identical bytes for both, with a multi-byte id and Unicode text.
- **Stays in `proxy.ts`:** the HTTP decision to pause, resume or reject, the pending-exec bookkeeping and kv handling. Supported operations are unchanged. No user-visible change, so no changelog entry.
- **Tests, added before the move:** `index.test.ts` tool resume and non-streaming rejection now check id, exec_id, result text, `isError` and the error message, not only the case. Both passed on the old code.
- `exec.test.ts` calls the module directly and gained hand-computed literal frames for the MCP success and error results. My first hand computation put `exec_id` before the oneof; protobuf-es writes in field-number order, which matches the RPC-03 recorded request-context bytes and the HEAD comparison.
- `__testInternals` no longer exposes `handleExecMessage` and `buildMcpToolDefinitions`.
- **Packaging:** `package.json` lists `tool-dispatch.ts`. The packed tree failed to load before the entry was added and passes `smoke:package` after it (54 models, auth enforced, 0 external fetches), as does the checkout.
- **Checks:** `npm run check` 695/695 (+161 vs TEST-01). LSP clean on the three changed sources. `git diff --check` clean. No live run: there is no wire change, and the bytes are proven identical offline.

## REF-05

**Response lifecycle.** Streaming and buffered handlers duplicate close, failure and checkpoint bookkeeping. Depends on REF-01 through REF-04.

- [x] Share attempt setup, terminal classification and cleanup. Keep SSE formatting, buffered JSON and their tool policies separate.
- [x] Add a paired response matrix in `index.test.ts` for success, upstream error, disconnect, early EOF and tool request. Preserve streaming-only retries where intentional.

**Accept:** each request terminates once; equivalent failures agree across modes. SSE can pause and resume; buffered mode rejects interactive tools without hanging.

Completion: 2026-12-14 · Both handlers now run attempts through one set of helpers in `proxy.ts`; SSE chunks, buffered JSON, the pause-vs-reject tool policy and streaming-only retries stay in each handler.

- **Shared:** `newCompletionIdentity`, `createStreamState` (seeded from the stored conversation), `watchClientClose` (returns a detach function), `attachAttemptFrames` (Connect parsing, HTTP-error and superseded filtering, `processServerMessage` wiring, end-frame parsing), `commitAttemptCheckpoint` and `classifyAttemptFailure` (HTTP error → end-frame error → complete → `bridge_terminated` → `premature_eof`).
- **Matrix first:** a new `paired response matrix` block runs success, upstream error, bridge crash, early EOF and "end frame then non-zero exit" through both modes and compares `{ok, code, text}`, checking one `[DONE]`/at most one finish reason for SSE and a single JSON body for buffered, and that no bridge or session entry is left. Separate tests pin per-scenario failure codes, the tool request (SSE ends with `tool_calls` and keeps the bridge paused; buffered writes one `McpResult` error before Cursor finishes and returns 200), streaming-only retry of a retryable error versus buffered failing on the first attempt, and client disconnect sending exactly one cancel in both modes.
- **Disagreement found and fixed (behavior change):** a complete end frame followed by a non-zero bridge exit returned the answer when streaming but 502 `bridge_terminated` when buffered. Both now return the answer. Removing the `receivedEnd` rule from `classifyAttemptFailure` fails 3 matrix tests.
- **Minor:** when a retryable end frame kills an attempt and no retry follows, streaming now reports Cursor's error instead of `bridge_terminated`.
- `proxy.ts` grows from 2,549 to 2,583 lines: the helpers carry doc comments, while each handler loses its duplicated parser, state and classification code.
- **Checks:** `npm run check` 705/705 (+171 vs TEST-01, +10 matrix tests). LSP clean on `proxy.ts` and `index.test.ts`. `git diff --check` clean. Live `--tool` smoke passed for `composer-2.5` and `cursor-grok-4.6`, text for `composer-2.5`. GPT models failed upstream at Cursor ("Network Error" from Cursor's end frame) on both HEAD and this change during the session, so they were excluded. Buffered mode was checked offline only; pi always streams.

## REF-06

**Model inventory and pricing.** `index.ts` mixes pricing, model presentation and provider registration; `proxy.ts` also owns discovery. Depends on TEST-01.

- [x] Extract pure price lookup and catalog normalization/cache policy. Retain `model-ids.ts` as the routing boundary and existing public exports.
- [x] Verify discovery failure, fallback registration, raw IDs, deduplication and representative costs in `models.test.ts` and `extension.test.ts`. No catalog refresh or price changes.

**Accept:** the same synthetic catalog produces identical advertised IDs, outbound IDs, context estimates and costs.

Completion: 2026-12-14 · New pure `model-catalog.ts` holds `CursorModel`, `inferContextWindow`, discovery normalization, cache parse/serialize/TTL freshness, price tables and `estimateModelCost`, effort dedup, `modelConfig` and `FALLBACK_MODELS`. All of it moved verbatim except for added `export`s and the extracted cache helpers. `proxy.ts` keeps discovery RPC, retries and cache file I/O; `index.ts` keeps registration; `model-ids.ts` stays the routing boundary. Public exports are unchanged: `index.ts` and `proxy.ts` re-export (`CursorModel`, `inferContextWindow`, pricing and presentation), and the packed tree loads offline through pi's jiti with the same index export list. Pinned before extraction and unchanged after: a synthetic catalog's advertised IDs, reasoning, context windows, costs, level map and outbound IDs, plus a SHA-256 digest of every bundled-catalog config and per-level outbound route. Discovery tests import a fresh proxy with `HOME` in a temp dir (the real cache was not written, confirmed by mtime). They cover trim/dedupe/name fallback/reasoning/sort for raw and Connect bodies, cache write and TTL reuse, three failed attempts falling back to the disk cache or `[]`, and invalid cache files. `extension.test.ts` adds fallback registration surviving empty discovery, discovered catalog dedup with costs, and raw mode IDs. No catalog refresh or price changes. `npm run check`: typecheck + 621/621 (+87 vs TEST-01, +10 vs REF-03). Diff check clean. No skips.

## REF-07

**Debug logging.** `index.ts` and `proxy.ts` duplicate debug settings and log-path selection. Depends on TEST-01.

- [x] Share configuration and writing through `secure-log.ts` or a focused helper. Keep event-specific summaries close to their producers.
- [x] Use synthetic fixtures in `security.test.ts` to check disabled logging, path selection and existing redaction behavior. Do not widen logged content.

**Accept:** both producers follow the same settings; disabled logging creates no file and enabled output stays compatible with the timeline reader.

Completion: 2026-12-14 · `secure-log.ts` now owns `isDebugLoggingEnabled` (the single `PI_CURSOR_PROVIDER_DEBUG` switch) and `createDebugLogger`: per-producer file env and tmpdir prefix, memoized default path, `ts/pid[/scope]/event` envelope, private append, fixed failure message. Fields are built lazily, only when enabled and inside the error guard. `proxy.ts` (`sanitizeForDebug` redaction) and `index.ts` (event summaries) keep their producer-specific content and file names, so the timeline viewer's `pi-cursor-provider-debug-*` match is unchanged. Producer tests passed before and after the change: the proxy log is 0600, redacted (no bearer), field order is unchanged, and `debug-log-timeline.mjs --latest --json` parses it with no errors; the extension writes no file when disabled (`0`/`off`/empty), and when enabled writes a 0600 `scope:"extension"` line with truncated content. A new unit test covers lazy disabled writes, default path naming and memoization, per-write file override, field order, contained builder failures and falsy switch values. Existing disabled-by-default and symlink-refusal tests pass. Behavior change: `PI_CURSOR_PROVIDER_EXTENSION_DEBUG_FILE` is now re-read on each write like the proxy override, instead of being fixed at first use. It was previously undocumented and is now in the README configuration table. Logged content was not widened. `npm run check`: typecheck + 627/627 (+93 vs TEST-01, +6 vs REF-06). The packed tree loads offline through pi's jiti. Diff check clean. No skips.
