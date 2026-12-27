# pi-cursor-provider

> **Internal product.** Versioned from 0.1.0 (see [CHANGELOG.md](CHANGELOG.md) and
> [docs/RELEASING.md](docs/RELEASING.md)). It began as a fork of
> [offbynan/pi-cursor-provider](https://github.com/offbynan/pi-cursor-provider) 0.7.0 (commit
> `a89ac0f`); upstream is a reference only. The package is `private` and is never published.

[Pi](https://github.com/badlogic/pi-mono) extension that provides access to [Cursor](https://cursor.com) models (Claude, GPT, Gemini, Grok, Kimi, Composer) via OAuth and a local OpenAI-compatible proxy.

Compared with upstream, it adds image input, checkpoint-preserving compaction and history archiving, retries for transient Cursor failures, reliable failure reporting, per-model context and cost estimates, reasoning-effort mapping, thinking-tag filtering and opt-in debug logging. See [Differences from upstream](docs/upstream-differences.md) for the history and rationale. Forked from [ndraiman/pi-cursor-provider](https://github.com/ndraiman/pi-cursor-provider).

## Requirements

* [Pi](https://github.com/earendil-works/pi-mono) 0.84 or newer, under the `@earendil-works` package namespace
* [Node.js](https://nodejs.org) 22.19 or newer
* An active [Cursor](https://cursor.com) subscription

Release 0.7 replaced the obsolete `@mariozechner` peer dependencies with `@earendil-works`; older Pi
installations under the old namespace are not supported.

## Install

Install from a checkout. Pi loads a local package in place, so install its
dependencies first:

```bash
cd /path/to/pi-cursor-provider
npm ci
pi install /path/to/pi-cursor-provider
```

Remove any npm copy first (`pi remove npm:@offbynan/pi-cursor-provider`) so the provider is not
registered twice. After editing the source, restart Pi; no build step is needed. The package is
source distributed and private; `npm pack` produces a local archive (see [Development](#development)).

### Upstream package

The upstream package is a separate product and can still be installed with:

```bash
# Via pi
pi install npm:@offbynan/pi-cursor-provider

# Or manually
git clone https://github.com/offbynan/pi-cursor-provider ~/.pi/agent/extensions/cursor-provider
cd ~/.pi/agent/extensions/cursor-provider
npm install
```

## Usage

```
/login cursor     # authenticate via browser
/model            # select a Cursor model
```

Login uses browser-based PKCE OAuth; no client secret is needed. After login, after a token
refresh, and the first time Pi uses a stored token in a session, the extension discovers your
account's models and re-registers them.

## Model selection

At startup the extension registers the model list from the last successful discovery, cached in
`~/.pi/agent/cursor-models-cache.json`, or the bundled catalog if there is no cache. Discovery
replaces it with your account's live catalog. An in-memory list is reused for 30 minutes. If
discovery fails after three attempts, the previous list stays registered. Catalog visibility does
not establish working access.

Cursor exposes variants for reasoning effort, thinking, and speed. The extension groups related variants under a canonical picker ID while preserving the exact advertised RPC IDs in a lookup table. Effort suffixes include `minimal`, `none`, `low`, `medium`, `high`, `xhigh`, `extra-high`, and `max`.

### Variant grouping

Each raw Cursor model ID is parsed into components:

```
{base}-{effort}[-thinking][-fast]
{base}[-thinking]-{effort}[-fast]
```

Examples:

| Raw Cursor ID                  | Base                | Effort   | Variant     |
| ------------------------------ | ------------------- | -------- | ----------- |
| `gpt-5.4-medium`               | `gpt-5.4`           | `medium` | —           |
| `gpt-5.4-high-fast`            | `gpt-5.4`           | `high`   | `-fast`     |
| `claude-4.6-opus-max-thinking` | `claude-4.6-opus`   | `max`    | `-thinking` |
| `gpt-5.1-codex-max-high`       | `gpt-5.1-codex-max` | `high`   | —           |
| `composer-2`                   | `composer-2`        | —        | —           |

Models sharing the same base, thinking mode, and speed are grouped even if only one mandatory effort tier exists. Pi's `thinkingLevelMap` selects an advertised tier; the proxy looks up its exact raw ID rather than assuming a suffix order.

| Pi Level  | Cursor Suffix                   |
| --------- | ------------------------------- |
| `off` | `none`, then the bare default; hidden if neither exists |
| `minimal` | `minimal`, then `none` or `low` |
| `low` | `low` or the nearest available fallback |
| `medium` | `medium` or the bare default |
| `high` | `high` or an available fallback |
| `xhigh` | `xhigh`, then `extra-high`, `max`, or `high` |
| `max` | `max`; hidden unless that tier is advertised |

Exact lookup preserves both historical and current suffix orders. Already raw IDs are left intact when no new effort is requested. For example, Fable's thinking variant uses `claude-fable-5-1-thinking-high`, while older Opus uses `claude-4.6-opus-high-thinking`.

```
pi selects: gpt-5.4-fast  +  effort: high    →  Cursor receives: gpt-5.4-high-fast
pi selects: gpt-5.4       +  effort: medium  →  Cursor receives: gpt-5.4-medium
pi selects: composer-2    +  (no effort)     →  Cursor receives: composer-2
```

**Collapsed** when Cursor returns either:

- **Multiple** effort suffixes for the same `(base, -fast, -thinking)` group, or
- **A single** variant whose parsed effort suffix is **non-empty** (for example only `claude-4.5-opus-high` is listed). The suffix is removed from the displayed ID so pi's reasoning-effort setting supplies it.

**Left as-is** when the group has **one** variant and the parsed effort suffix is **empty** — typically IDs with no effort segment, such as `composer-2`, `gemini-3.1-pro`, or `kimi-k2.5`.

### Raw model IDs

To see all raw Cursor model variants without dedup, start Pi with any non-empty value:

```bash
PI_CURSOR_RAW_MODELS=1 pi
```

## Configuration

Set these environment variables before starting Pi.

| Env var | Default | Description |
| ------- | ------- | ----------- |
| `PI_CURSOR_PROVIDER_DEBUG` | off | Any value except empty, `0`, `false` or `off` enables JSONL debug logging |
| `PI_CURSOR_PROVIDER_DEBUG_FILE` | auto in tmpdir | Override the proxy debug log file path |
| `PI_CURSOR_PROVIDER_EXTENSION_DEBUG_FILE` | auto in tmpdir | Override the extension-event debug log path (same `PI_CURSOR_PROVIDER_DEBUG` switch) |
| `PI_CURSOR_BRIDGE_INITIAL_TIMEOUT_MS` | `120000` | Kill bridge if no HTTP/2 activity within this many ms of spawn |
| `PI_CURSOR_BRIDGE_ACTIVITY_TIMEOUT_MS` | `300000` | Kill bridge if no HTTP/2 activity for this many ms after the first frame |
| `PI_CURSOR_BRIDGE_PING_INTERVAL_MS` | `15000` | HTTP/2 PING interval to detect dead connections |
| `PI_CURSOR_BRIDGE_PING_TIMEOUT_MS` | `10000` | Timeout for each HTTP/2 PING before declaring the connection dead |
| `PI_CURSOR_BRIDGE_STALL_TIMEOUT_MS` | `120000` | Kill bridge if no data received from Cursor within this many ms |
| `PI_CURSOR_MAX_BRIDGE_RETRIES` | `2` | Max transparent retries after the first attempt. Decimal digits only (0–9007199254740991); `0` disables retries. Missing, negative, malformed or larger values use `2`. |
| `PI_CURSOR_TURN_ARCHIVE_THRESHOLD` | `20` | Keep this many recent turns as raw blobs; older turns are archived as inline text |
| `PI_CURSOR_RAW_MODELS` | off | Any non-empty value disables model deduplication and shows raw Cursor model IDs |

Timeout, stall and archive settings take positive integers; `0` or a non-numeric value uses the
default. Archiving replaces old turns only when every required blob is available locally, so no
context is silently dropped.

## Limitations

* **Privacy.** Model names preserve Cursor's privacy labels. In particular, **Fable is marked
  `NO ZDR`**. Do not treat the bridge's ghost mode header as a zero data retention guarantee, and do
  not send sensitive material to a model without confirming your organization's policy.
* **Pricing** is an estimate, not a Cursor invoice. Recent base rates are taken from
  [Cursor's pricing pages](https://cursor.com/docs/models-and-pricing), including
  [Fable 5.1](https://cursor.com/docs/models/claude-fable-5-1),
  [GPT 5.6 Sol](https://cursor.com/docs/models/gpt-5-6-sol), and
  [Grok 4.6](https://cursor.com/docs/models/grok-4-6). Missing prices use family or generic
  estimates. Account surcharges and long-context premiums are not included. The proxy scales usage
  for compaction, so its token counts are not a reliable billing record.
* **Output limits.** Discovery does not supply output limits. The registered 64,000 token output
  budget is an adapter default; the proxy does not forward `max_tokens` as an enforced Cursor
  generation limit.
* **Context windows** are family estimates, not measured capacity. They drive Pi's compaction
  thresholds. When Cursor reports a tighter cap, the proxy scales reported usage
  (`round(usedTokens × piWindow / cursorWindow)`) so compaction still fires in time.

  | Family | Window |
  | ------ | ------ |
  | Claude without an explicit larger window in the ID | 200 k |
  | Gemini 2.5 / 3.x | 1 M |
  | GPT nano / mini variants | 128 k |
  | GPT 5.5 | 1 M |
  | GPT 5.6 Sol / Terra / Luna (Cursor's documented default, not the 1M maximum) | 272 k |
  | GPT-5.x (other) | 400 k |
  | Grok 4 | 256 k |
  | Kimi K2.x | 262 k |
  | Anything with `-1m` suffix | 1 M |
  | Unknown / Composer | 200 k |

* **State is in memory.** Checkpoints and blobs live in the Pi process. A restart rebuilds the
  conversation from Pi's message history.
* **Non-streaming requests** reject interactive tool calls instead of pausing for a result.

## Troubleshooting

* **"A previous request for this session was still running and has been cancelled."** Pi sent a new
  request before the previous Cursor stream closed. The provider keeps at most one live bridge per
  session and stops the older one.
* **Upstream errors** show Cursor's own error title, detail and display information. Transient
  errors (`internal`, `unavailable`, `deadline_exceeded`) and bridge crashes are retried up to
  `PI_CURSOR_MAX_BRIDGE_RETRIES` times, but only before any text, reasoning or tool output has been
  streamed. A stream that ends without Cursor's end frame, or an HTTP error status, is reported as a
  failure rather than an empty answer.
* **Slow first token or timeouts on large conversations.** Cursor may fetch many conversation blobs
  before streaming. The proxy sends an SSE keepalive comment every 15 seconds. Raise
  `PI_CURSOR_BRIDGE_INITIAL_TIMEOUT_MS` or `PI_CURSOR_BRIDGE_STALL_TIMEOUT_MS` if Cursor needs longer.
* **`Unrecognised exec request (fields …)` or `Unhandled exec request "…"` warning.** Cursor sent
  an exec type that is newer than the generated schema, or one the proxy has no reply for. The proxy
  never guesses a reply, so the bridge may stall until `PI_CURSOR_BRIDGE_STALL_TIMEOUT_MS` and then
  retry. Each field number or type is warned about once. Exec types the proxy does not implement but
  knows the result type for get an empty typed result (see `EMPTY_EXEC_RESULTS` in `proxy.ts`).
  Native Cursor tools such as read, shell and fetch are rejected so the model uses Pi's tools. If
  cursor-agent is newer than the pinned schema, re-extract (see [Protocol schema](#protocol-schema)).
  To find a request's name, search the Cursor CLI bundle for the schema string; the matching
  `ExecClientMessage` string gives the result field:

  ```bash
  grep -o '"ExecServerMessage|[^"]*"' "$(dirname "$(readlink -f "$(which cursor-agent)")")/index.js" | tr '|' '\n'
  ```

### Debug log timeline

When `PI_CURSOR_PROVIDER_DEBUG=1` is enabled, the proxy writes timestamped JSONL logs to
`os.tmpdir()` by default. Logs can contain prompts, responses and tool arguments; keep them private.
Turn a log into a compact human-readable timeline with:

```bash
npm run debug:timeline -- --latest
npm run debug:timeline -- /path/to/pi-cursor-provider-debug-2026-04-08T14-06-07-565Z-41184.log
```

Add `--json` if you want the parsed summary as JSON instead of formatted text.

## Security

The proxy binds only to `127.0.0.1` and uses an ephemeral random bearer token. Pi supplies that token automatically; the Cursor OAuth credential never becomes the local bearer token. Browser Origin headers and unexpected Host headers are rejected. Chat requests require JSON, have a finite body size, and are validated before upstream credentials are resolved.

This is not a sandbox against code already running as your user. Extensions have full process access. Debug logging is explicitly opt in and can contain prompts, responses, and tool arguments. Keep logs private and inspect them before sharing. New log files are created with owner only permissions, symlink targets are rejected, and log write failures do not print payloads to stderr.

## How it works

```
pi  →  openai-completions  →  localhost:PORT/v1/chat/completions
                                      ↓
                              proxy.ts (HTTP server)
                                      ↓
                              h2-bridge.mjs (Node HTTP/2)
                                      ↓
                              api2.cursor.sh gRPC
```

1. **PKCE OAuth** — browser-based login to Cursor, no client secret needed
2. **Model discovery** — queries Cursor's `GetUsableModels` gRPC endpoint
3. **Local proxy** — translates OpenAI `/v1/chat/completions` to Cursor's protobuf/HTTP2 Connect protocol
4. **Tool routing** — rejects Cursor's native tools, exposes pi's tools via MCP

### Session state

The proxy maintains per-session conversation state to enable multi-turn conversations with tool call continuations and clean lifecycle handling.

#### State storage

- **Keyed by session ID** — pi injects its session ID into every request via a `before_provider_request` hook; the proxy uses it to key both bridge state and the stored conversation checkpoint.
- **Checkpoint** — Cursor sends a `conversationCheckpointUpdate` message after each completed turn. The proxy stores the latest checkpoint and reuses it on the next request, so Cursor picks up exactly where it left off without rebuilding the full conversation from scratch.
- **Blob store** — protobuf blobs referenced by the checkpoint are cached locally and served back to Cursor on demand via `getBlobArgs` / `setBlobArgs`.
- **In-memory only** — all state lives in process memory. A proxy restart loses checkpoints; the next request rebuilds from pi's message history.

#### Tool continuations

When Cursor requests a tool call, the proxy pauses the SSE stream, stores the live bridge in memory, and returns the tool call to pi. When pi sends the result on the next request, the proxy forwards it into the same in-flight Cursor run so the continuation stays part of the original turn.

#### Lifecycle cleanup

Session state is cleared on Pi lifecycle events for session switch, fork, `/tree`, and shutdown. Compaction deliberately preserves the Cursor checkpoint.

#### Error resilience

Transient Cursor errors (`internal`, `unavailable`, `deadline_exceeded`) and bridge crashes are retried automatically — up to `PI_CURSOR_MAX_BRIDGE_RETRIES` times — without dropping the SSE connection to pi. The last good checkpoint survives all error types and is used on retry. If Cursor sends a checkpoint before a client disconnect, that checkpoint is also preserved.

## Development

This repository dogfoods the provider: `.pi/settings.json` loads the checkout (`".."`), so Pi sessions started here use the working tree after a restart. Releases follow [docs/RELEASING.md](docs/RELEASING.md).

```bash
npm ci
npm run check
HOME="$(mktemp -d)" npm run smoke:package
npm pack
```

`smoke:package` loads the extension offline in an empty `HOME` and checks registration and local proxy authentication. To check a packed archive instead of the checkout, unpack it and set `PI_SMOKE_PACKAGE_ROOT` to the unpacked `package` directory. That directory needs `@bufbuild/protobuf` available, for example by linking this checkout's `node_modules`.

Live tests send only synthetic prompts and require explicit opt in plus existing Cursor authentication:

```bash
npm run test:live -- --live cursor-grok-4.6 gpt-5.6-sol
npm run test:live -- --live --tool cursor-grok-4.6
```

`npm pack` runs the offline checks first and writes a local archive. The package is private: npm refuses to publish it, and it has no publishing configuration. Install it from a checkout or a local archive.

### Protocol schema

`proto/schema/*.proto` is extracted from a local cursor-agent installation. `proto/schema/source.json` pins the cursor-agent version, the `index.js` hash and the root types. The runtime files `proto/agent_pb.ts` and `proto/aiserver_pb.ts` are generated from that schema. Regenerating them needs only `npm ci`, because it uses the pinned `buf` and `protoc-gen-es`, and must leave no diff:

```bash
npm run proto:generate                        # rewrites proto/agent_pb.ts and proto/aiserver_pb.ts
npm run proto:generate -- /tmp/agent-proto    # or generate elsewhere to compare
npm run proto:extract -- --check              # requires the pinned cursor-agent build
```

Extraction parses the bundle without running cursor-agent. It evaluates only its protobuf descriptor modules in an isolated context and reads no credentials. To adopt a newer cursor-agent, run `npm run proto:extract -- --agent-dir <version dir> --update-pin`, regenerate, and review both diffs. The literal wire tests in `exec.test.ts` ("wire stability across schema regeneration") must keep passing: a schema change must not alter what the provider sends or how it reads Cursor's messages without a deliberate test update.

## Credits

OAuth flow and gRPC proxy adapted from [opencode-cursor](https://github.com/ephraimduncan/opencode-cursor) by Ephraim Duncan.
