# Differences from upstream

[README](../README.md) · [Changelog](../CHANGELOG.md) · [Upstream changelog](upstream-changelog.md)

Historical notes on how this fork differs from [offbynan/pi-cursor-provider](https://github.com/offbynan/pi-cursor-provider) 0.7.0, with the rationale for each change. The [README](../README.md) describes current behavior and configuration; where they differ, the README and the code take precedence. Changes made after these notes are listed in the [Changelog](../CHANGELOG.md); sections they affect carry a **Current behavior** note.

## Unknown exec types no longer stall the bridge (local fork)

Cursor sometimes sends an exec request whose type is missing from the bundled schema in
`proto/agent_pb.ts`. It decodes with an `undefined` case. Previously the proxy logged
`UNHANDLED exec case: "undefined". Bridge may stall.` and sent no reply, so Cursor waited until the
stall timeout.

The proxy now finds the request's field number and replies with an empty result on the matching
result field. `UNKNOWN_EXEC_RESULT_FIELDS` in `proxy.ts` holds the map, copied from the schema that
the Cursor CLI ships (`cursor-agent` 2026.12.10). Most results reuse their request's number, but
not all: `mini_swe_agent_bash` is 52 → 55 and `computer_use_end_turn` is 60 → 57. Plain metadata
fields, such as `machine_id` (57) and `accept_hook_additional_contexts` (55), are ignored.

Cursor asks for MCP server state (`mcp_state_exec_args`, field 36) every turn. That reply is sent
silently. Any other mapped request is recorded in the debug log as `exec.unknownReplied`. A request
with no mapping gets a single warning per field number and an `exec.unhandled` debug event. To find
its name, search the Cursor CLI bundle for the schema string:

```bash
grep -o '"ExecServerMessage|[^"]*"' "$(dirname "$(readlink -f "$(which cursor-agent)")")/index.js" | tr '|' '\n'
```

The matching `ExecClientMessage` string gives the result field.

> **Current behavior:** since RPC-03 and RPC-04 the schema is generated from cursor-agent
> 2026.12.10 and names all 17 of these requests. `UNKNOWN_EXEC_RESULT_FIELDS` is gone:
> `EMPTY_EXEC_RESULTS` in `proxy.ts` answers each one with an empty message of its generated result
> type, with the same bytes and logging as before. Field numbers the schema does not know are
> warned about once and get no reply. The old `Args` → `Result` name guess for named but
> unimplemented cases is removed. See the [README troubleshooting](../README.md#troubleshooting).

## Image support

This fork extends the proxy to handle images in OpenAI-style `image_url` content parts:

- **Base64 images** — `data:image/png;base64,...` payloads are extracted from the request, stored as blobs in Cursor's protobuf format, and forwarded to the upstream API.
- **Multi-turn state** — images are tracked per conversation turn and threaded correctly through session checkpoints, forks, and resumes.
- **Transparent to callers** — no API changes; just include standard `image_url` content parts in your messages as you would with any OpenAI-compatible client.

The upstream repo does not support images at all — they are silently ignored or cause request failures. This fork handles them properly end-to-end.

## `pi -p` exit fix

The upstream repo causes `pi -p` (non-interactive mode) to hang indefinitely after printing a response. Two bugs were responsible:

1. **Empty end-stream body misclassified as error.** Cursor's Connect end-stream frame often has a 0-byte body. `JSON.parse("")` throws, so the proxy took the error path even on clean completions.
2. **Bridge never unref'd on error path.** `bridge.end()` and `bridge.unref()` were only called in the success branch. On the error path the h2-bridge child process stayed ref'd, blocking process exit.

This fork fixes both: empty and non-JSON end-stream bodies are treated as success, and the bridge is always unref'd regardless of the outcome.

## Removed dead eviction code

The upstream proxy included a 30-minute TTL eviction mechanism (`evictStaleConversations`, `CONVERSATION_TTL_MS`, `sessionScoped`, `lastAccessMs`). All conversations created by pi include a session ID, permanently exempting them from TTL eviction, so this code was never reachable. This fork removes it.

## Conservative context window estimates

Cursor's `GetUsableModels` RPC does not return context or output limits. `inferContextWindow(id)` uses family estimates, not measured capacity. Claude remains registered at 200 k unless the ID explicitly indicates a larger window, because Cursor historically enforced a tighter cap than the native model specification. A `1M` display name alone does not establish the enforced capacity.

| Family | Window |
| ------ | ------ |
| Claude without an explicit larger window in the ID | 200 k |
| Gemini 2.5 / 3.x | 1 M |
| GPT nano / mini variants | 128 k |
| GPT 5.5 | 1 M |
| GPT 5.6 Sol / Terra / Luna | 272 k |
| GPT-5.x (other) | 400 k |
| Grok 4 | 256 k |
| Kimi K2.x | 262 k |
| Anything with `-1m` suffix | 1 M |
| Unknown / Composer | 200 k |

These estimates inform compaction thresholds. The runtime scaling below handles tighter caps when Cursor reports them. They are not a guarantee that every listed model supports the inferred maximum.

## Checkpoints across compaction

Pi compaction shortens the local message list, but Cursor's server checkpoint still carries conversation state and blob references. The `session_compact` hook deliberately preserves that checkpoint. Clearing it can lose server context because a synthetic reconstruction is not always equivalent. Session switches, forks, tree changes, and shutdown still clean up their state.

## Context window scaling when Cursor enforces a tighter cap

Cursor sometimes enforces a tighter context window at runtime than what the model ID implies (for example, capping Gemini at 200 k even though we registered 1 M). In that case the raw `usedTokens` from Cursor's `ConversationTokenDetails` would appear far below pi's compaction threshold, so pi would never compact — then Cursor would eventually error with a context-overflow.

This fork reads `maxTokens` from `ConversationTokenDetails` and, when Cursor's cap is tighter than the inferred window, scales `total_tokens` proportionally:

```
total_tokens = round(usedTokens × piWindow / cursorWindow)
```

That makes pi's compaction threshold fire at the right time relative to the window Cursor is actually enforcing.

## Per-model cost estimation

The upstream repo provides no cost data, so pi cannot show per-turn cost estimates for Cursor models.

This fork ships a detailed cost table (input / output / cache-read / cache-write prices in $/M tokens) covering every current model family — Claude 4.x, GPT-5.x, Gemini 2.5/3.x, Grok 4, Kimi K2, and Composer — plus a pattern-based fallback for variants not yet in the table. Pi uses this data to display cost estimates after each turn.

## Model deduplication with reasoning-effort mapping

Cursor's `GetUsableModels` RPC can return dozens of near-duplicate IDs that differ only by effort suffix (e.g. `gpt-5.4-low`, `gpt-5.4-medium`, `gpt-5.4-high`, `gpt-5.4-xhigh`). The upstream passes all of these through verbatim, producing a cluttered model list where the user must manually pick the right suffix and pi's reasoning-effort setting is ignored.

This fork deduplicates them: model variants that share the same base ID and differ only by effort suffix are collapsed into a single entry with `supportsReasoningEffort: true` and an effort map keyed by pi's reasoning levels (`minimal` / `low` / `medium` / `high` / `xhigh`). Pi's thinking-level setting then drives the effort suffix automatically, and the model list stays manageable. See the [Model Mapping](../README.md#model-selection) section for the full deduplication rules.

## Thinking-tag filtering

Some models (notably certain Gemini variants) emit reasoning content inline with the response, wrapped in tags like `<think>`, `<thinking>`, `<reasoning>`, or `<thought>`. The upstream passes this through as raw text, polluting the main response with unrendered XML tags.

This fork detects and strips these tags in the proxy's stream processor, routing the extracted content to the `reasoning_content` SSE field so pi renders it as structured reasoning rather than as part of the assistant's reply.

## Upstream error display

Cursor supplies user facing text in protobuf `aiserver.v1.ErrorDetails`. The adapter decodes the same `CustomErrorDetails` title, detail, and additional information that Cursor's CLI displays. It ignores diagnostic `debug` fields and analytics. If structured display text is unavailable, it preserves Cursor's raw Connect message. There are no model specific messages or code to explanation translations.

Streaming errors use an OpenAI compatible SSE error object so Pi receives the actual message, not `Provider finish_reason: error`. Explicit upstream retryability is preserved. Native rate limit messages are no longer relabeled as context overflow.

## Structured debug logging

The upstream has no observability. This fork adds opt-in JSONL event logging (set `PI_CURSOR_PROVIDER_DEBUG=1`) covering every stage of a request: HTTP ingress, message parsing, checkpoint reads/writes, bridge lifecycle, tool call pauses, tool result resumes, and stream completion. A bundled `debug:timeline` script converts a raw log file into a compact human-readable timeline for diagnosing proxy behaviour.

```bash
npm run debug:timeline -- --latest
```

> **Current behavior:** the extension can write its own event log (`PI_CURSOR_PROVIDER_EXTENSION_DEBUG_FILE`). The timeline shows retry, stall and error events and labels events from older log formats as legacy. See the README's [Debug log timeline](../README.md#debug-log-timeline).

## Transparent retry for transient errors

When Cursor returns a retryable Connect-level error (`internal`, `unavailable`, `deadline_exceeded`) or the bridge process crashes mid-request, the proxy now automatically retries on a fresh HTTP/2 bridge — up to `PI_CURSOR_MAX_BRIDGE_RETRIES` times (default 2). The SSE response to pi stays open; the client sees at most a brief pause.

Retry is only attempted when no content has been streamed yet (so partial responses are never replayed). On retry the proxy rebuilds the Cursor request using the pre-turn checkpoint and replays cleanly.

Previously these transient errors were surfaced as `finish_reason: "error"`, requiring the user to manually continue each time.

> **Current behavior:** `PI_CURSOR_MAX_BRIDGE_RETRIES=0` disables retries, and malformed or negative values use the default. The replay uses the pre-turn snapshot even on the first turn. See the Unreleased changelog entry.

## HTTP/2 PING keepalive and stall detection

The bridge now configures HTTP/2-level PINGs (`PI_CURSOR_BRIDGE_PING_INTERVAL_MS` / `PI_CURSOR_BRIDGE_PING_TIMEOUT_MS`) so dead TCP connections (NAT timeout, load-balancer cycling) are detected within seconds rather than waiting for the 5-minute activity timeout.

Additionally, a stall timer (`PI_CURSOR_BRIDGE_STALL_TIMEOUT_MS`, default 120 s) kills the bridge if no data arrives from Cursor — catching cases where the HTTP/2 connection is technically alive but the server is stuck processing a stale checkpoint.

## Usage reporting on tool-call continuations

When the proxy pauses mid-turn for a tool call and responds with pending tool calls (the partial-wait path), it now reports meaningful `usage` token counts instead of zeros. The stored `lastTotalTokens` from the previous stream segment is scaled proportionally if Cursor is enforcing a tighter context window than the model's nominal size. This lets pi track cumulative token usage accurately across multi-step tool-call turns.

## Bridge timeout hardening

The upstream `h2-bridge.mjs` used a 30-second initial connection timeout and a 120-second activity timeout. Large conversations require Cursor to deserialise a big checkpoint and complete many `getBlobArgs` round-trips before it starts streaming tokens, which regularly exceeded these limits and caused compaction to fail with a `terminated` error.

This fork raises the defaults (120 s initial, 300 s activity) and makes them configurable via `PI_CURSOR_BRIDGE_INITIAL_TIMEOUT_MS` and `PI_CURSOR_BRIDGE_ACTIVITY_TIMEOUT_MS` (see [Configuration](../README.md#configuration)).

## Bridge termination error propagation

In the upstream, if the `h2-bridge` child process exits before producing any response (e.g. due to a timeout), the proxy sends a `finish_reason: "stop"` with empty content on the streaming path, and a silent 200 OK on the non-streaming path. Pi receives what looks like a successful but empty response, then fails compaction with an opaque `terminated` error.

This fork checks the bridge exit code in both paths:
- **Streaming path** — if the bridge exits with code ≠ 0 before any response, an SSE error chunk is sent so pi surfaces a real failure.
- **Non-streaming path** — same condition returns a 502 JSON error.
- **Both paths** — the conversation state is preserved so the next retry can resume from the last good checkpoint rather than rebuilding from scratch.

> **Current behavior:** failure detection no longer depends only on the exit code. Cursor HTTP error statuses, and streams that end without Cursor's Connect end frame, are also reported as failures (SSE error or 502). See the Unreleased changelog entry.

## Conversation history archiving

Cursor's `AgentService/Run` RPC is stateless per request: each turn sends the full conversation state as a checkpoint blob, and the server fetches individual turn blobs via `getBlobArgs` as needed. For a long conversation every request incurs O(history) round-trips; the compaction turn is the worst case because Cursor must read the entire history to generate a summary.

This fork folds turns older than a configurable tail into a single `ConversationSummaryArchive` protobuf blob that stores the transcript as **inline text**. The server reads one blob instead of hundreds, cutting round-trips from O(N) to O(tail):

| Scenario | `getBlobArgs` before | `getBlobArgs` after |
| ---------------------- | --------------------- | ------------------- |
| 100-turn compaction | ~300 | ~61 |
| 20-turn normal turn | ~60 | ~60 (unchanged) |

The tail size is configurable via `PI_CURSOR_TURN_ARCHIVE_THRESHOLD` (default 20, see [Configuration](../README.md#configuration)).

Archiving is conservative: old turns are only replaced if every required blob is already in the local store. If any blob is missing the turns are left as-is, so no context is silently dropped.

## SSE keepalive during blob-fetching

Before the first token arrives, the proxy is silent: it sends HTTP 200 headers immediately but emits no SSE events while Cursor fetches conversation blobs. If pi's HTTP client has a request timeout (or a "time since last data" idle timeout), it fires during this window and the request is aborted with `Error: Request timed out.`

This fork starts a 15-second keepalive timer alongside the SSE stream. While the response is open and no data has been sent yet, the timer periodically writes an SSE comment (`: ping`) which is invisible to pi's message parser but resets any inactivity timer in the HTTP layer.

## Conversation state preserved on transient errors

Previously, a bridge timeout (`exit code ≠ 0`) or a Connect-level error from Cursor caused the proxy to call `conversationStates.delete(convKey)`, wiping the stored checkpoint. On the next request pi would rebuild the Cursor conversation from scratch — losing any context accumulated since the last compaction.

Neither failure mode actually invalidates the checkpoint. A bridge timeout means Cursor stopped responding to the current request, not that its conversation state is corrupt. A Connect error (e.g. rate limit, transient upstream failure) also leaves the prior checkpoint intact.

This fork removes both deletes. The last good checkpoint survives errors, so the next request resumes from where the conversation was rather than starting over.

## Checkpoint saved on client disconnect

When pi closes the SSE connection (e.g. its own request timeout fires), the proxy previously guarded checkpoint persistence behind `if (!cancelled)`, discarding any checkpoint that Cursor had already sent for that turn. On the next request the proxy used a stale checkpoint, losing the partial turn's context.

This fork removes the `!cancelled` guard. If Cursor sent a checkpoint before the disconnect, it is saved and the retry picks it up.

## Release 0.7 test notes

In release testing, Cursor streamed responses from Grok 4.6, GPT 5.6 Sol, and Claude Opus 5. Grok also completed a tool call and result replay. Fable requests were blocked by Cursor's administrative model access controls. The adapter now displays Cursor's own error title, detail, and additional display information rather than replacing them with local explanations or a generic finish reason. Astra was absent from the account catalog and has no verified Cursor ID in this release. Catalog visibility does not establish working access.
