# Protocol maintenance

[Guide](README.md) · [Architecture](ARCHITECTURE.md) · [Protocol tasks](tasks/02-protocol/README.md)

How the Cursor protocol definitions are produced, checked and updated. Background and evidence are in the protocol cards RPC-01 to RPC-05.

## Provenance

| Item | Value |
|---|---|
| Source | Local cursor-agent install, version `2026.12.10-bbb5732`, `index.js` sha256 `03f16434…53d6d4` |
| Authorization | Maintainer, 2026-12-14 (RPC-02): extract from the local install, and track the extracted schema and the extraction script |
| Tracked schema | `proto/schema/agent.proto` (`agent.v1`), `proto/schema/aiserver.proto` (`aiserver.v1`) |
| Pin | `proto/schema/source.json`: version, hash and roots |
| Roots | `agent.v1.AgentService` methods `Run` and `GetUsableModels`, plus every message type the provider imports |
| Generator | `@bufbuild/buf` 1.76.0, `@bufbuild/protoc-gen-es` 2.10.2 (exact devDependencies), options `target=ts,import_extension=js,ts_nocheck=true` |
| Runtime output | `proto/agent_pb.ts`, `proto/aiserver_pb.ts` (tracked and shipped) |

The extracted schema is the only proprietary input in the repository. The cursor-agent bundle itself is never copied. Extraction parses `index.js` and evaluates only its protobuf descriptor modules in an isolated `vm` context. It never runs the CLI, and it reads no credentials. The bundle carries no comments, reserved ranges or field options, so the generated `.proto` files have none either.

## Prerequisites

- Node ≥22.19 and `npm ci`. Generation needs nothing else.
- Extraction also needs the pinned cursor-agent build installed locally (see `scripts/extract-agent-proto.mjs` for how it locates it). This is the one external input. Without it, extraction cannot be checked; generation and all tests still run.

## Offline checks

Run these after any change to the schema, the generator or protocol code. None of them contacts Cursor.

```bash
npm run proto:generate                         # rewrites proto/agent_pb.ts and proto/aiserver_pb.ts
git diff --exit-code -- proto/                 # must be empty: generation is reproducible
npm run proto:extract -- --check               # schema matches the pinned bundle (needs it installed)
npm run check                                  # typecheck + all tests
```

`proto:extract --check` uses `~/.local/bin/agent` by default. If cursor-agent has been upgraded since the pin, it refuses the newer bundle. Point it at the pinned build with `--agent-dir ~/.local/share/cursor-agent/versions/2026.12.10-bbb5732`.

The tests that protect the protocol are in `exec.test.ts`:

- **wire stability across schema regeneration**: literal bytes recorded before RPC-03 for exec replies, tool definitions, MCP arguments, MCP results, checkpoints and a full `buildCursorRequest`. They must not change unless the wire format is meant to change.
- **typed exec replies**: a literal table of every exec request case and its result case, checked against the generated schema. It fails when a regeneration adds a request case.
- **every exec request case in the generated schema gets exactly one reply**: no request type may be left unanswered.

`scripts.test.ts` checks double generation and extraction drift. `bridge.test.ts` checks the request headers.

## Updating to a newer cursor-agent

1. Install the new cursor-agent. Extract against it and record the new pin:

   ```bash
   npm run proto:extract -- --agent-dir ~/.local/share/cursor-agent/versions/<version> --update-pin
   npm run proto:generate
   ```

2. Review `git diff proto/schema/` before the generated TypeScript. For every message the provider uses (the roots in `source.json`), look for:
   - renamed fields at the same number: rename them in code, and keep the values unless there is evidence for a change;
   - type changes, for example `bytes` to `google.protobuf.Value`: confirm the encoding is unchanged;
   - new `ExecServerMessage` request cases, and changed result numbers.
3. Run `npm run check`. Typecheck errors show the renames. Test failures show changed wire bytes or unanswered request cases.
4. Map every new exec request case. Either add it to `EMPTY_EXEC_RESULTS` in `tool-dispatch.ts` with its result case, taken from the schema and never inferred from the name, or handle it explicitly. Then add it to the literal table in `exec.test.ts`.
5. If the provider starts using a new message type, add it to `roots.types` in `source.json` and extract again.
6. Repeat the [offline checks](#offline-checks), then the [live verification](#live-verification-opt-in). Record the diff summary and the results on a protocol card and in the changelog.

## Request headers

`h2-bridge.mjs` sends `x-cursor-client-version: cli-2026.01.09-231024f` and `x-cursor-client-type: cli`. It also sends `x-ghost-mode: true`, a bearer token, a random `x-request-id` and `te: trailers`.

- `Run` uses `application/connect+proto` with `connect-protocol-version: 1`.
- `GetUsableModels` uses `application/proto` without a Connect version.

RPC-05 kept the client version: its age alone is no evidence that it is incompatible. Change it only for a cited reason, such as a server rejection or a verified requirement, and update `bridge.test.ts` with it.

## Remaining fallbacks

These replies are policy, not protocol facts. Revisit them when the schema or Cursor's behavior changes.

- **Native Cursor tools are rejected:** read, ls, grep, write, delete, shell, shell stream, background shell, shell stdin and fetch get a rejection or error result, so the model uses Pi's MCP tools.
- **Empty typed results:** the 22 cases in `EMPTY_EXEC_RESULTS` get an empty message of their generated result type. Two have different request and result numbers: `mini_swe_agent_bash` 52 → 55 and `computer_use_end_turn` 60 → 57. Cursor sends the MCP state request (36) every turn; it is answered without a log entry.
- **No guessing:** a named case outside the table, or an unknown field number, gets one warning and no reply. The bridge may then stall until `PI_CURSOR_BRIDGE_STALL_TIMEOUT_MS` and retry. Metadata-only messages are ignored.
- **Renamed field values:** `ConversationStateStructure.agent_type` (22) carries `"pi"` and `UserMessage.thread_id` (17) carries the message ID. Cursor's own CLI leaves both unset for a root agent. They are kept until RPC-06 compares them live.

## Live verification (opt-in)

Live checks send synthetic prompts with your Cursor login. They are approved for this project (see [Maintainer decisions](README.md#maintainer-decisions-2026-12-14)), but are never part of `npm run check`.

```bash
npm run test:live -- --live composer-2.5 cursor-grok-4.6             # text replies
npm run test:live -- --live --tool composer-2.5 cursor-grok-4.6      # MCP tool round trip
```

Pass model IDs explicitly: the script's default list names a model that is not registered (tracked in RPC-06). The tool run exercises the request context, the per-turn MCP state request and an MCP tool call with its result.

To see which exec requests Cursor actually sent, enable the debug log for one run (`PI_CURSOR_PROVIDER_DEBUG=1`, plus `PI_CURSOR_PROVIDER_DEBUG_FILE` pointing to a temporary file) and count `server_message` events by case. The log contains prompts; keep it private and delete it afterwards. Using Pi in this repository exercises the same code (dogfooding).
