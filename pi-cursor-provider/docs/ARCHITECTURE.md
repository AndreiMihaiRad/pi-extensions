# Architecture

[Board](KANBAN.md) · [Roadmap](ROADMAP.md) · [Protocol](PROTOCOL.md)

How a request flows through the provider, who owns each resource, and what ends each request. Verified against the code on 2026-12-14 (DOC-02). Each lifecycle claim names the code that implements it and, where one exists, the test that enforces it.

## Overview

1. **PKCE OAuth** — browser-based login to Cursor, no client secret needed
2. **Model discovery** — queries Cursor's `GetUsableModels` gRPC endpoint
3. **Local proxy** — translates OpenAI `/v1/chat/completions` to Cursor's protobuf/HTTP2 Connect protocol
4. **Tool routing** — rejects Cursor's native tools, exposes pi's tools via MCP

The proxy maintains per-session conversation state to enable multi-turn conversations with tool call continuations and clean lifecycle handling.

### State storage

- **Keyed by session ID** — pi injects its session ID into every request via a `before_provider_request` hook; the proxy uses it to key both bridge state and the stored conversation checkpoint.
- **Checkpoint** — Cursor sends a `conversationCheckpointUpdate` message after each completed turn. The proxy stores the latest checkpoint and reuses it on the next request, so Cursor picks up exactly where it left off without rebuilding the full conversation from scratch.
- **Blob store** — protobuf blobs referenced by the checkpoint are cached locally and served back to Cursor on demand via `getBlobArgs` / `setBlobArgs`.
- **In-memory only** — all state lives in process memory. A proxy restart loses checkpoints; the next request rebuilds from pi's message history.

### Tool continuations

When Cursor requests a tool call, the proxy pauses the SSE stream, stores the live bridge in memory, and returns the tool call to pi. When pi sends the result on the next request, the proxy forwards it into the same in-flight Cursor run so the continuation stays part of the original turn.

### Lifecycle cleanup

Session state is cleared on Pi lifecycle events for session switch, fork, `/tree`, and shutdown. Compaction deliberately preserves the Cursor checkpoint.

### Error resilience

Transient Cursor errors (`internal`, `unavailable`, `deadline_exceeded`) and bridge crashes are retried automatically — up to `PI_CURSOR_MAX_BRIDGE_RETRIES` times — without dropping the SSE connection to pi. The last good checkpoint survives all error types and is used on retry. If Cursor sends a checkpoint before a client disconnect, that checkpoint is also preserved.

## Modules

| Module | Owns |
|---|---|
| `index.ts` | Pi extension entry: provider registration, OAuth wiring, model refresh, session cleanup hooks, `pi_session_id` injection |
| `auth.ts` | PKCE login, polling and token refresh against Cursor |
| `model-catalog.ts` | Pure catalog code: normalization, cache format and TTL, pricing, context-window estimates, `FALLBACK_MODELS` |
| `model-ids.ts` | Picker IDs and effort levels to outbound Cursor model IDs (`resolveModelId`) |
| `proxy.ts` | Local HTTP server, request validation, session keys, model discovery I/O, both response handlers and the shared attempt helpers |
| `bridge-lifecycle.ts` | `BridgeLifecycle`: which bridge owns a session, paused tool turns, heartbeats, grace kills and shutdown |
| `conversation-state.ts` | Run-request building from a checkpoint or reconstructed turns, blob stores, `commitConversation` |
| `tool-dispatch.ts` | Exec protocol: MCP tool definitions, typed replies and rejections, MCP result frames |
| `connect-frames.ts` | Connect framing, the incremental frame parser, `prematureEOF` |
| `cursor-errors.ts` | Decoding Cursor's end-frame errors and their retryability |
| `secure-log.ts` | Opt-in private debug logs |
| `h2-bridge.mjs` | Child process that holds the HTTP/2 connection to Cursor |
| `proto/` | Generated definitions; see [PROTOCOL.md](PROTOCOL.md) |

## Request path

1. **Registration.** `index.ts` registers models from the discovery cache (`loadCachedModels`) or `FALLBACK_MODELS`, then refreshes them with `getCursorModels` once a token is available. `before_provider_request` adds `pi_session_id` to each Cursor request.
2. **Ingress.** `startProxy` serves `/v1/chat/completions` on 127.0.0.1. It checks the per-instance bearer before reading the body, then validates the request (`validateChatRequest`) and resolves the model (`resolveModelId`). Tests: `security.test.ts` "proxy ingress security", "bounded body cleanup".
3. **Session keys.** `handleChatCompletion` derives a bridge key and a conversation key from `pi_session_id` (`deriveBridgeKey`, `deriveConversationKey`). Without one, it hashes the first 200 characters of the first user message. Tests: `conversation.test.ts` "deriveBridgeKey", "deriveConversationKey".
4. **Resume or run.** If the bridge key has a paused tool turn and the request carries tool results, the request resumes it (see Tool pause and resume). Otherwise `parseMessages` splits history into completed turns and the current turn, and `buildCursorRequest` builds a `Run` request. The request starts from the stored checkpoint, or from reconstructed turns when there is none. Tests: `conversation.test.ts` "buildCursorRequest — turn reconstruction", "parseMessages — structured tool turns", "fork discards checkpoint, reconstruction takes over".
5. **Bridge.** `startBridge` calls `lifecycle.replace`, spawns `h2-bridge.mjs` through `bridgeFactory`, writes the Connect-framed request and starts a 5 s client heartbeat. It then registers the bridge as the session's running owner. Parent and child exchange length-prefixed envelopes (`lpEncode`); the Connect frames travel inside them. Tests: `bridge.test.ts`, `stream-lifecycle.test.ts` "bridge process failures".
6. **Server messages.** `attachAttemptFrames` parses Connect frames and passes each message to `processServerMessage`. It drops frames from superseded attempts and bytes after an HTTP error status. Text and thinking deltas go to the handler's `onText`, and token deltas update the usage counters. Blob requests are answered from the attempt's blob store (`handleKvMessage`), and exec requests go to `handleExecMessage` (`tool-dispatch.ts`). Checkpoints are re-encoded and buffered. Tests: `exec.test.ts`, `connect-frames.test.ts`.
7. **Response.** `stream !== false` goes to `handleStreamingResponse` → `writeSSEStream`; `stream: false` goes to `handleNonStreamingResponse`. Both use the shared helpers under "Shared response lifecycle" in `proxy.ts`. Each mode keeps its own output format and tool policy, and only streaming retries.

## Ownership

| State | Owner | Invariant | Tests |
|---|---|---|---|
| Running bridge per session (`lifecycle.running`, alias `sessionBridges`) | `BridgeLifecycle.register` / `replace` / `closed` | At most one live bridge per bridge key. Only the current owner can commit, retry or pause (`superseded`). | `stream-lifecycle.test.ts` "replacement isolates late callbacks", "late checkpoint and failing close cannot corrupt replacement state or retry" |
| Paused tool turns (`lifecycle.paused`, alias `activeBridges`) | `pause` / `claimPaused` / `dispose` | A stale attempt cannot pause. A resume takes the entry exactly once. | `stream-lifecycle.test.ts` "late tool callback cannot repopulate active bridges after shutdown" |
| Heartbeats and grace timers | `BridgeLifecycle` (`heartbeats`, `deadlines`) | Cleanup is idempotent: cancel is sent once, one 10 s grace kill is armed, and shutdown clears every timer. | `stream-lifecycle.test.ts` "repeated session cleanup cancels once and arms one grace timer", "shutdown clears pending graceful termination timers and kills only once" |
| Conversation state (`conversationStates`) | `proxy.ts`; written only through `commitConversation` | Checkpoints and blobs are merged on commit. A retry replays the pre-turn snapshot, never partial progress. | `conversation.test.ts` "commitConversation", "blob retention across archiving and cleanup"; `stream-lifecycle.test.ts` "retry replays only the pre-turn snapshot" |
| Pending exec requests (`StreamState.pendingExecs`) | Streaming handler and `handleToolResultResume` | Tool results are matched by tool call ID and sent with the original exec id and exec_id. | `proxy-integration.test.ts` "tool-call continuation reuses the live bridge…", "partial tool-result batches stay in-flight…" |

## Lifecycle traces

### Normal completion

| Step | Streaming | Buffered |
|---|---|---|
| Output | Content, reasoning and tool-call chunks as they arrive, after `res.writeHead(200)` | Collected text only (thinking is dropped) |
| End frame without error | Flush the tag filter, send `finish_reason: "stop"`, usage, `[DONE]`; end the response; `bridge.end()` | `bridge.end()`; the response waits for close |
| Bridge close | `lifecycle.closed`, `commitAttemptCheckpoint` | `lifecycle.closed`, `commitAttemptCheckpoint`, then 200 JSON with usage |

A complete end frame counts as success even if the bridge then exits non-zero. Tests: `proxy-integration.test.ts` "paired response matrix" ("success", "end frame then non-zero exit").

### Failure

`classifyAttemptFailure` runs on close, unless the stream paused for a tool or already finished. It checks, in order:

1. a chat HTTP error status (`chatHttpError`, code `upstream_http_error`);
2. Cursor's end-frame error;
3. success, if a complete end frame arrived;
4. a non-zero bridge exit (`bridge_terminated`, worded by `classifyBridgeFailure`);
5. otherwise `premature_eof`.

Streaming reports the failure in the 200 stream as usage, an `error` event and `[DONE]`. Buffered returns 502 JSON with the same code and message. If a non-retryable end-frame error arrives while streaming, it is reported immediately. A paused stream whose bridge later exits non-zero reports `bridge_connection_lost`. Tests: `proxy-integration.test.ts` "Connect EOF …", "chat HTTP …", "paired response matrix" ("expected failure codes per scenario").

### Retry (streaming only)

`writeSSEStream` retries when:

- the attempt ends with a retryable Cursor error (`internal`, `unavailable`, `deadline_exceeded`, or Cursor's own retryable flag), or exits non-zero;
- no text, reasoning or tool output has been sent;
- the retry budget remains (`PI_CURSOR_MAX_BRIDGE_RETRIES`, default 2);
- the conversation has a checkpoint to replay, or the failure was a retryable Cursor error.

The retry rebuilds the request from the pre-turn checkpoint snapshot and completed turns, starts a new bridge and reattaches. The SSE response stays open. A retryable error with no retry left is reported as Cursor's error. Buffered requests never retry. Tests: `stream-lifecycle.test.ts` "stream replay safety"; `proxy-integration.test.ts` "retryable upstream error: streaming retries before output, buffered fails without retry".

### Replacement

Pi can send a new request for a session before the previous bridge has closed. The root fix belongs in Pi core, which would need to sequence requests until the earlier close fires. The provider therefore defends at spawn time: `startBridge` calls `lifecycle.replace`, which marks the old bridge disposed, releases its ownership and kills it. Retiring the bridge before the kill matters, because the child can report close synchronously. If the old bridge was still mid-turn, a streaming response starts with a one-line warning and buffered responses log only. A bridge that already delivered a non-retryable end frame (`lifecycle.finish`), and whose child is merely still closing, is replaced silently. Late frames, checkpoints, tool calls and closes from the old attempt are ignored (`superseded`). A new user message on a paused tool turn uses `lifecycle.dispose` instead, so no warning is shown. Tests: `proxy-integration.test.ts` "a new request kills a still-running bridge for the session and warns once", "a new user message cancels a paused tool turn without a stale warning", "a completed turn whose bridge has not closed yet is replaced without a warning"; `stream-lifecycle.test.ts` "replacement isolates late callbacks".

### Tool pause and resume

- **Streaming pause:** an MCP exec request becomes a `tool_calls` chunk. The bridge moves to the paused map with its heartbeat (`lifecycle.pause`), and the SSE response ends with `finish_reason: "tool_calls"` and `[DONE]`. The bridge stays open.
- **Resume:** the next request with tool results claims the paused entry (`claimPaused`). If results are still missing, the bridge is paused again and the response lists only the unresolved calls. Otherwise `handleToolResultResume` writes `mcpToolResultFrame` for each call and continues on the same bridge using `writeSSEStream` or `writeBufferedResponse` according to the resume request. Neither path retries after tool results have been sent. If the paused bridge has died, the request starts a new run.
- **Buffered:** each MCP exec request is answered at once with `mcpToolErrorFrame` ("Tool calls not supported in non-streaming mode"), so Cursor can finish the turn.

Tests: `proxy-integration.test.ts` "tool-call pause closes the SSE without cancelling the live bridge", "tool-call continuation reuses the live bridge…", "partial tool-result batches stay in-flight…", "paired response matrix" ("tool request…").

### Disconnect and stalls

- **Streaming disconnect:** `cleanupBridge` → `lifecycle.disconnect` releases ownership, sends `cancelAction`, ends stdin and arms the 10 s grace kill. The close handler can still commit the final checkpoint until replacement or session cleanup permanently retires that detached bridge.
- **Buffered disconnect:** `lifecycle.interrupt` cancels without releasing ownership. The close handler commits, then answers 499 `client_closed` if headers were not sent.
- **Stalls:** the streaming stall timer (`PI_CURSOR_BRIDGE_STALL_TIMEOUT_MS`, default 120 s) resets on every frame. On expiry it ends the bridge the same way as a disconnect, and the close is then classified as above. No offline test covers the stall timer.
- **Keepalive:** a 15 s SSE comment keeps Pi's request alive while Cursor fetches blobs.

Tests: `proxy-integration.test.ts` "paired response matrix" ("client disconnect cancels the bridge once"), "stream cancellation sends cancelAction and persists the latest checkpoint and blob store immediately"; `stream-lifecycle.test.ts` "client disconnect still commits the final checkpoint and clears the grace timer".

### Session cleanup and shutdown

`index.ts` calls `cleanupSessionState` on `session_before_switch`, `session_before_fork`, `session_before_tree` and `session_shutdown`. That disposes the session's bridge (cancel and grace kill) and drops its conversation state. `session_shutdown` also calls `stopProxy`, which closes the server and runs `cleanupAllSessionState` → `lifecycle.shutdown`. That disposes every bridge and clears all timers. Tests: `conversation.test.ts` "session cleanup", "session cleanup hook wiring"; `stream-lifecycle.test.ts` "shutdown terminates an active stream and clears timers and listeners"; `extension.test.ts` "extension shutdown authentication lifecycle".

## Design rule

Keep policy differences explicit. Shared code owns transport and state transitions; it must not force non-streaming clients to support paused tools, and it must not retry automatically after output is visible.
