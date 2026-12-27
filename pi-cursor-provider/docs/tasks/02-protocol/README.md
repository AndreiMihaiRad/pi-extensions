# Protocol compatibility

[Board and dependencies](../../KANBAN.md) · [Architecture](../../ARCHITECTURE.md)

## RPC-01

**Audit the schema.** `proto/agent_pb.ts` describes `Run` as unary; the bridge streams. `proxy.ts` maps 17 missing request fields. Neither observation establishes the current upstream contract. No dependencies.

- [x] Inventory used methods, envelopes, exec request/result numbers and metadata. Compare with an authorized, versioned reference if available.
- [x] Record source, date, version, permitted use and confidence per difference. Separate generator, runtime, client header and protocol versions. No runtime edits.

**Accept:** a dated comparison covers `Run`, `GetUsableModels` and every mapped field. Explicitly flag unverifiable entries and missing prerequisites for generation.

Completion: 2026-12-14 · Offline comparison at `4ebc8d9` (provider 0.7.1). High confidence in local observations below; upstream compatibility unverified for both methods and every tag. Reviewed tracked files, generated declarations, bridge, proxy and README against one another. No runtime change; no live comparison or refresh (out of scope).

- `proto/agent_pb.ts` (last change `2251c60`, 2026-05-10): proto3 `agent.v1`, `agent.proto`, protoc-gen-es 2.10.2 `target=ts`; installed protobuf runtime 2.11.0. Neither is an upstream schema version. Repository sources used for local review only. README attributes the fallback map to cursor-agent 2026.12.10; no authorized versioned schema or generation recipe tracked. Attribution is secondary evidence, not permission to extract or redistribute. RPC-02 needs a maintainer-supplied, permitted, pinned input including imports and generation settings.
- `h2-bridge.mjs` and `proxy.ts`: local uint32 BE length + payload (initial config, then bytes); HTTP/2 POST `/agent.v1.AgentService/` + method, `te: trailers`, bearer authorization, ghost mode true, request UUID, CLI client header `cli-2026.01.09-231024f`. Status and grpc-status travel separately on stderr.
- `Run`: descriptor unary AgentClientMessage → AgentServerMessage, implementation bidirectional `application/connect+proto`, Connect version 1, flags byte + uint32 BE length + payload, end bit 2. Run request tag 1; exec wrapper tag 2 both ways. Local mismatch confirmed; no evidence to change either contract. `GetUsableModels`: both unary, corresponding Request → Response, `application/proto`, raw protobuf with framed decode fallback. No Connect version header for unary.
- Generated ExecServerMessage → ExecClientMessage pairs (same number): shell 2, write 3, delete 4, grep 5, read 7, ls 8, diagnostics 9, request context 10, MCP 11, shell stream 14, background shell spawn 16, list MCP resources 17, read MCP resource 18, fetch 20, record screen 21, computer use 22, write shell stdin 23. Metadata: id 1 and exec_id 15 both ways, span_context 19 server only. Declaration inventory does not imply tool support.
- Absent from generated cases; `UNKNOWN_EXEC_RESULT_FIELDS` sends empty length-delimited results retaining IDs. Same-tag pairs: execute_hook 27, subagent 28, redacted_read 29, force_background_shell 30, force_background_subagent 31, mcp_state_exec 36 (quiet), subagent_await 37, smart_mode_classifier 38, canvas_diagnostics 40, shell_allowlist_precheck 41, mcp_allowlist_precheck 42, web_fetch_allowlist_precheck 43, git_diff 44, conversation_search 53, agent_store_conflict 54. Different tags: mini_swe_agent_bash 52 → 55, computer_use_end_turn 60 → 57. README labels incoming 55 and 57 as metadata; neither is a request key. All 17 names and meanings remain unverified upstream; retain fallbacks.

## RPC-02

**Reproducible generation.** The generated header names `agent.proto`, but no source or generation command is tracked. Depends on RPC-01 and an authorized schema source.

- [x] Pin inputs and generator configuration; add a documented generation command to `package.json` with required lockfile changes. Track source only if permitted.
- [x] Generate twice into isolated output and compare. Do not replace the runtime artifact here.

**Accept:** a clean checkout with documented prerequisites produces identical outputs without manual edits. If source is unavailable, record the blocker instead of reconstructing guessed definitions.

Completion: 2026-12-14 · **Source authorized by the maintainer (2026-12-14):** extract from the local cursor-agent install `~/.local/bin/agent` → `versions/2026.12.10-bbb5732`, track the extracted schema and script, install the pinned generator, and scope the schema to the provider's types.

**Extraction:** `scripts/extract-agent-proto.mjs` (`npm run proto:extract`).

- The bundle embeds protobuf-es 1.10.1 "compact" descriptors. The script parses `index.js` with the pinned `typescript`, then evaluates only the 80 generated descriptor modules, the compact runtime, the 12 bundled protobuf runtime modules and the `AgentService` literal. They run in a `vm` context with no require, fs, network or process access. The CLI entry point never runs and no credentials are read.
- Roots are `AgentService.Run`, `AgentService.GetUsableModels` and the 59 message types the provider imports, all listed in `proto/schema/source.json`. That file also pins the version and the `index.js` sha256 `03f16434…53d6d4`. A mismatched bundle is refused unless `--update-pin` is passed; `--check` reports drift.
- Output is deterministic `.proto` with fully qualified type references. It covers 989 messages and 79 enums: `proto/schema/agent.proto` (`agent.v1`) and `aiserver.proto` (16 `aiserver.v1` types), with Google well-known types imported. The header records what the bundle cannot supply: comments, reserved ranges and field options such as packed or deprecated.

**Generation:** `scripts/generate-proto.mjs` (`npm run proto:generate -- <out>`) runs the exact-pinned devDependencies `@bufbuild/buf` 1.76.0 and `@bufbuild/protoc-gen-es` 2.10.2 with `target=ts`, matching the current artifact's generator. The default output `proto/generated/` is git-ignored, and `proto/agent_pb.ts` is unchanged. `npm ci` blocks buf's postinstall, but buf works from its platform package.

**Evidence:**

- Two generations into isolated temp directories were byte-identical.
- A clean copy of the checkout (tracked plus new files) after `npm ci --prefer-offline` produced output identical to that, and `proto:extract --check` passed there.
- A fidelity check loaded the generated TypeScript and compared it with the bundle's runtime descriptors: 989 messages, 79 enums, 3,698 fields (number, name, json name, kind, type, label, proto3 optional, oneof, map) and 2 methods (kind and I/O), with 0 mismatches.
- An unpinned bundle was refused, and an edited schema was reported as drift (both exit 1).
- `scripts.test.ts` gained 2 tests: offline double generation with the pinned plugin, which also asserts bidi `Run`; and extraction `--check`, skipped only when the pinned cursor-agent is absent (it ran here).
- `npm run check`: 635/635 (+101 vs TEST-01). `git diff --check` is clean. The pack contents are unchanged: schema tooling is not shipped.

**Handoff to RPC-03** (informational, nothing changed): against the current `agent_pb.ts` (492 messages, all methods unary), the new schema has bidi `Run`, 102 current-only types (for example `ConversationState`, `ConversationTurn`), and 38 shared messages with removed or changed fields. Provider-used examples:

- `UserMessage`: 4 `mode` int32 → `AgentMode` enum; 10 `selected_context_blob` → `conversation_state_blob_id`; 17 `correlation_id` → `thread_id`.
- `ConversationStateStructure`: 2 `turns_old` removed; 21 and 22 renamed or retyped.
- `McpArgs.args`: `map<string, bytes>` → `map<string, Value>`; `McpToolDefinition.input_schema`: `bytes` → `Value`.
- `ToolCall`: Exa calls 26 and 27 removed.
- `SelectedImage`: nested types renamed.

## RPC-03

**Refresh generated definitions.** Changes to descriptors can affect dispatch even when TypeScript compiles. Depends on RPC-02 and TEST-03.

- [x] Regenerate `proto/agent_pb.ts`; compare field numbers, oneofs, service kinds and wire types against the audit.
- [x] Adapt only required compile-time integration points in `proxy.ts` and fixtures. Review generated changes separately from policy changes.

**Accept:** repeat generation leaves no diff; typecheck and compatibility fixtures pass. Explain every changed method or field used by the provider.

Completion: 2026-12-14 · **Regenerated** `proto/agent_pb.ts` and the new `proto/aiserver_pb.ts` from the RPC-02 schema (cursor-agent 2026.12.10), using `npm run proto:generate`.

- Generator options are now explicit: `target=ts,import_extension=js,ts_nocheck=true`. The old file carried `// @ts-nocheck` without recording the option, and the new file needs `.js` relative imports.
- The default output is now `proto/`, and the script trims protoc-gen-es's trailing blank line.
- Regenerating twice leaves no diff (checksums identical), and `proto:extract --check` passes.

**Compared against the old file (492 messages, 17 enums; RPC-01 audit):**

- 975 `agent.v1` messages plus 16 `aiserver.v1` types; 102 old-only types, none of them used by the provider.
- Services: `Run` is now bidi-streaming instead of unary; the old file had marked every method unary. The provider sends raw `rpcPath` strings, so method kinds do not affect transport.
- The provider's `as any` field reads and string result cases (exec IDs, tool args, kv blob fields, interaction deltas, `tokenDetails`, all 16 `sendExecResult` cases) were audited against both schemas. Only `McpArgs.args` differs.

**Changed fields the provider uses**, all at unchanged numbers and wire types:

- `UserMessage` 10 `selected_context_blob` → `conversation_state_blob_id`.
- `UserMessage` 17 `correlation_id` → `thread_id`.
- `UserMessage` 4 and `ConversationStateStructure` 10 `mode`: int32 → `AgentMode` enum, same varint.
- `ConversationStateStructure` 22 `client_name` → `agent_type`. The raw selected-context blob writes field 22 itself; its comment now records both names.
- `McpArgs.args`: `map<string, bytes>` holding serialized Values → `map<string, google.protobuf.Value>`.
- `McpToolDefinition.input_schema`: Value bytes → `Value`.

Semantics of the renamed fields are not reinterpreted; values sent are unchanged, and any meaning question is left to RPC-04 or live verification.

**Dispatch risk found and fixed:** 17 exec requests (27–31, 36–38, 40–44, 52–54, 60) decoded as unknown fields before and got empty replies. They are now named oneof cases, so they would have reached the "UNHANDLED exec case" guessed-reply branch. That branch logs every time, and for 52→55 and 60→57 it would reply on the wrong field. `handleExecMessage` now maps a named case's field number through `UNKNOWN_EXEC_RESULT_FIELDS` to `replyWithEmptyResult`, with the same bytes and logging (36 quiet), and the raw `$unknown` path stays. A mutation check that disabled the branch failed 18 tests.

**Regression tests added before regenerating**, recorded with the old schema: a new `exec.test.ts` block, "wire stability across schema regeneration", with:

- literal reply bytes for all 17 mapped fields;
- MCP arguments decoded from literal `Value` bytes (string, number, struct);
- exact request-context reply hex including a tool JSON schema;
- checkpoint re-encoding byte for byte, including an unknown field 900;
- `buildCursorRequest` request and blob digests with fixed UUIDs.

After regeneration a further guard was added: every exec oneof case in the generated schema gets exactly one reply or tool call, with no error.

Existing helpers that assumed old-schema `$unknown` decoding now walk raw bytes, with unchanged expectations. Fixtures were renamed to the new field names; the MCP fixture now sends `Value` strings instead of raw text.

**Behavior changes:**

- An MCP argument that is not a valid `Value` fails decoding of the whole message instead of falling back to text. Cursor's own CLI uses this schema.
- The encoder's string fallback emits a string `Value`; it is unreachable for JSON-parsed arguments.
- The package is about 600 kB larger. An uncached jiti load of the definitions takes ~375 ms instead of ~205 ms, measured over 3 runs.

**Verification:**

- Pack includes `proto/aiserver_pb.ts`. `smoke:package` passed from both the checkout and the unpacked archive (54 models, auth enforced, 0 external fetches).
- Two pre-existing pi-lens blockers in rewritten `proxy.ts` were fixed without behavior change: `DebugValue` return type and `sendSSE` parameter type.
- `npm run check`: 657/657 (+123 vs TEST-01). `git diff --check` is clean. No live requests were made.

## RPC-04

**Typed tool replies.** `handleExecMessage` uses string guesses and generic MCP results for unrelated cases. Depends on RPC-03.

- [x] Replace verified cases in `proxy.ts` with their generated result types. Retain a narrow path for genuinely unknown fields.
- [x] In `exec.test.ts`, check correlation IDs, differing request/result tags, metadata-only messages and unsupported requests. Do not add new tool execution capabilities.

**Accept:** known cases serialize the intended result variant; unknown metadata cannot trigger a guessed reply. Document behavior for unmapped requests.

Completion: 2026-12-14 · **Typed replies for every request case**; wire bytes unchanged; guessed replies removed.

**Change (`proxy.ts`):**

- `EMPTY_EXEC_RESULTS` maps 22 request cases to their generated result cases. It is checked at compile time with `satisfies Partial<Record<ExecRequestCase, ExecResultCase>>`, and each reply is `create()` of the result field's generated message type.
- It replaces three mechanisms: the 17-entry numeric `UNKNOWN_EXEC_RESULT_FIELDS` raw `$unknown` writer, the `diagnosticsArgs` special case, and `miscCaseMap`, which sent an unrelated `McpResult` for the MCP resource, record-screen and computer-use requests.
- Payloads stay empty on purpose: that is what these requests have always received, and choosing error or rejection variants would be new policy. Native tools keep their existing rejections.
- Debug logging is unchanged: `exec.unknownReplied` with request and result numbers, quiet for 36 and for the five that were never logged.
- **Unmapped behavior:**
  - A named case outside the table gets no reply and one warning per case (`Unhandled exec request "…"`) plus `exec.unhandled`. The `Args` → `Result` name guess is removed; it would misroute 52 → 55 and 60 → 57.
  - Unknown field numbers get one warning per number and no reply.
  - Metadata-only messages (id, exec_id, span_context, machine_id, flags 55, 58, 59) are silent and get no reply. They no longer write an empty `exec.unhandled` event.
  - Documented in README troubleshooting and `docs/upstream-differences.md`.

**Tests (`exec.test.ts`, new "typed exec replies" block, written first):**

- A literal 33-row table, request case → result case, is checked against the generated schema so it covers every case except `mcpArgs`. Each row checks that id 9 and exec_id `e-9` are echoed, `machine_id` is ignored, the result case is the expected one (including 52 → 55, 60 → 57 and 44 → `gitDiffResponse`), there are no unknown fields, and no warning is printed.
- Metadata-only messages: no reply, no warning.
- An unimplemented named case: no reply over two calls, a single warning. This failed before the change (2 guessed frames).
- The RPC-03 literal wire tests pass unchanged.
- Mutation checks, each reverted: removing the `computerUseEndTurnArgs` entry and re-pointing `miniSweAgentBashArgs` to `shellResult` each failed 4 tests.

**Live (approved, synthetic prompts):**

- `smoke-live.mjs --live` for `composer-2.5`, `cursor-grok-4.6` and `gpt-5.6-sol` passed in text mode and in `--tool` round-trip mode (6/6, streamed, no stalls).
- A repeat `composer-2.5 --tool` run with the debug log in a temp directory, counted by message case only and then deleted, showed Cursor sending `requestContextArgs`, `mcpStateExecArgs` (named since RPC-03, answered by the new path) and `mcpArgs`, with no unknown fields.
- The script's default model list includes `claude-fable-5-1`, which is not registered here, so a run without model IDs fails before sending. This is out of scope; noted on RPC-06.

**Checks:** `npm run check` 693/693 (+159 vs TEST-01). `git diff --check` clean.

**Field meanings (follow-up RPC-06):** a read-only check of the cursor-agent bundle found that the CLI never sets `ConversationStateStructure.agent_type` (22) or `UserMessage.thread_id` (17) for a root agent; the provider sends `"pi"` and the message ID. `UserMessage.conversation_state_blob_id` (10) declares blob type `agent.v1.ConversationStateStructure`, which matches what the provider stores, so that one is confirmed. Values are unchanged here.

## RPC-05

**Client compatibility.** `h2-bridge.mjs` sets a fixed client version; age alone is not proof of incompatibility. Depends on RPC-01.

- [x] Compare declared version and unary versus streaming headers against verified requirements. Record the decision to retain or update them.
- [x] Test header construction in `bridge.test.ts` using synthetic inputs. No live requests or speculative version changes.

**Accept:** header expectations are covered for both modes, and any change has a cited compatibility reason.

Completion: 2026-12-14 · Retain `cli-2026.01.09-231024f` and existing headers. Local HTTP/2 observations match RPC-01: both POST, CLI/ghost metadata, UUID, synthetic bearer, trailers; unary GetUsableModels uses raw proto without Connect version, Run uses Connect proto v1. No verified upstream requirement to change either; age and CLI schema attribution do not establish one. `bridge.test.ts` 8 passed, `npm run check` typecheck + 579/579 (+45), diff check clean. No skips; external requests excluded.

## RPC-06

**Field values after the schema rename.** RPC-03 kept the provider's values for fields whose names changed. The cursor-agent 2026.12.10 bundle shows that the CLI leaves `ConversationStateStructure.agent_type` (22, formerly `client_name`) and `UserMessage.thread_id` (17, formerly `correlation_id`) unset for a root agent. The provider sends `"pi"` and the message ID. Depends on RPC-04.

- [x] Compare live behavior with the current values and with both fields unset (dogfooding plus `npm run test:live --tool`), including resumed sessions with checkpoints. Change a value only with evidence.
- [x] Fix `scripts/smoke-live.mjs`'s default model list, which names the unregistered `claude-fable-5-1`.

**Accept:** each field has a recorded decision with live evidence; literal wire tests are updated deliberately if values change.

Completion: 2026-12-14 · **Keep both values.** Live behavior is identical with and without them, so there is no evidence to justify a change.

- **Method:** a temporary, uncommitted `RPC06_UNSET` switch in `conversation-state.ts` left `UserMessage.thread_id` (17) and `ConversationStateStructure.agent_type` (22) unset. Decoding a built run request confirmed the switch: `threadId` set and `agentType: "pi"` by default; both absent with the switch on.
- **Runs per setting:** `npm run test:live` text and `--tool` replay, plus a temporary untracked two-turn script. Turn 1 asks Cursor to remember a synthetic codeword. Turn 2, in the same session, is built from the stored checkpoint and asks for the codeword.
- **Results (identical for both settings):**
  - `composer-2.5` and `cursor-grok-4.6`: text ✓, tool replay ✓, resume ✓ (checkpoint present, codeword recalled).
  - `gpt-5.6-sol`: failed every run in both settings with Cursor's own "Network Error … trouble connecting to the model provider". The same failure appeared on the v0.2.0 HEAD earlier the same day while other models worked, so it is an upstream outage, not a field effect.
- **Decision:** `agent_type = "pi"` and `thread_id = messageId` stay. The CLI leaves both unset for a root agent, but Cursor accepts either form and nothing observable depends on them. Literal wire tests are unchanged. The experiment switch and script were removed.
- **Smoke script:**
  - Defaults are now `composer-2.5`, `cursor-grok-4.6` and `gpt-5.6-sol`, with a comment to check `pi --list-models cursor`.
  - An unregistered ID now records `ok: false, "Model is not registered"` and the run continues. It previously aborted before printing any results. Verified live: `claude-fable-5-1 composer-2.5` reports the failure and the success, with exit code 1, and the no-argument default run executes all three.
- **Side finding:** the resumed second turn began with "A previous request for this session was still running". The first bridge had delivered its complete end frame but its child had not yet closed, so `startBridge` treated it as stale. This is tracked as REL-07.
