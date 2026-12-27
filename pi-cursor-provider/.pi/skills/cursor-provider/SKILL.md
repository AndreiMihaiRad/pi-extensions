---
name: cursor-provider
description: Use when changing, debugging, or reviewing this Pi extension's model routing, streaming proxy, Cursor bridge, or session lifecycle.
---

# Cursor provider work guide

Start at the boundary closest to the symptom. Consult the README and the relevant guide in `docs/` (`models.md`, `configuration.md`, `troubleshooting.md`) for documented behavior, then verify it against the implementation and tests.

| Concern | Start here | Offline tests |
| --- | --- | --- |
| Pi registration, lifecycle | `index.ts`, `auth.ts` | `extension.test.ts`, `conversation.test.ts` (session cleanup hooks) |
| Pricing, context limits, catalog normalization and cache policy | `model-catalog.ts` (discovery I/O in `proxy.ts`) | `models.test.ts`, `extension.test.ts` |
| Model IDs, effort mapping, routing | `model-ids.ts` | `models.test.ts`, `index.test.ts` |
| OpenAI-compatible streaming, replay, shutdown | `proxy.ts` (shared attempt helpers under "Shared response lifecycle"; SSE and buffered handlers keep their own output and tool policy), `bridge-lifecycle.ts` (bridge ownership, timers) | `proxy-integration.test.ts` (session handling, tool resume, "paired response matrix" comparing both modes), `stream-lifecycle.test.ts` (shutdown, replay safety, bridge process failures) |
| HTTP/2 transport and keepalive | `h2-bridge.mjs` | `bridge.test.ts` |
| Turn/blob reconstruction, archiving, session commits | `conversation-state.ts` | `conversation.test.ts` |
| Connect framing and end-of-stream | `connect-frames.ts` | `connect-frames.test.ts`, `bridge.test.ts` |
| Tool execution messages and protocol compatibility | `tool-dispatch.ts` (exec replies, MCP tool definitions and results; HTTP pause/resume stays in `proxy.ts`), `proto/agent_pb.ts` + `proto/aiserver_pb.ts` (generated, see `docs/PROTOCOL.md`) | `exec.test.ts` (literal wire tests) |
| Error propagation and logging | `cursor-errors.ts`, `secure-log.ts`, `proxy.ts` | `errors.test.ts`, `security.test.ts` |
| Model snapshot tooling | `scripts/refresh-models.mjs` | `scripts.test.ts` |
| Protocol schema extraction and generation | `scripts/extract-agent-proto.mjs`, `scripts/generate-proto.mjs`, `proto/schema/` (pinned in `source.json`) | `scripts.test.ts` |

## Boundary checks

Use `docs/ARCHITECTURE.md` as a map, not proof of behavior. Trace only the relevant path:

- Separate parent/child envelopes from Connect frames. Compare HTTP status, protocol termination and child exit independently. Keep wire expectations independent of the generated encoder and cite a versioned source for field mappings.
- For replacement races, drive two controlled bridges for one session. Deliver late events from the old attempt and inspect ownership, timers and checkpoint writes. Reuse `ControlledBridge` in `stream-lifecycle.test.ts` or `FakeBridge` in `test-helpers.ts` (shared, stateless fixtures) instead of sleeps.
- Compare streaming and non-streaming outcomes without assuming identical tool policies. Check packaged files and public imports when moving runtime code.

## Regression checks

Compare results with TEST-01 when available. Separate existing failures from new ones; if typecheck stops the full check, report Vitest as not run.

- Streaming: distinguish keepalives from visible content. Simulate failure before and after the first output; retries must not duplicate text or tool calls. A failed bridge must not look like a successful empty turn.
- Sessions: check which checkpoint survives transient failures, disconnects, and compaction. Confirm that tool continuations resume the intended conversation.
- Models: compare the advertised Pi ID and reasoning level with the exact outbound Cursor ID. Use a small synthetic catalog rather than refreshing the snapshot for a routing test.

Use existing fixtures or the bridge test seam in `proxy.ts`. Run a focused suite with `npm test -- bridge.test.ts` (substitute the relevant file). Use `npm run check` for full offline verification. Live smoke tests are separate and require explicit approval.
