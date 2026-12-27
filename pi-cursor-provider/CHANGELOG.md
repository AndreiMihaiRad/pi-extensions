# Changelog

All notable changes are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html); see [docs/RELEASING.md](docs/RELEASING.md). History before 0.1.0 is in [docs/upstream-changelog.md](docs/upstream-changelog.md).

## [Unreleased]

## [0.3.0] - 2026-12-27

### Changed

* **Breaking:** Pi 1.12 is now the oldest supported version, and the one the type checks and tests run against. The peer dependency range no longer excludes Pi 1.x.

## [0.2.2] - 2026-12-15

### Fixed

* A transient failure after submitting tool results now reports the error instead of replaying the request and risking duplicate tool calls.
* A disconnected bridge can no longer overwrite a newer turn’s checkpoint after the replacement bridge closes.
* Tool continuations requested with `stream: false` now return a JSON completion on the original bridge instead of an event stream.

## [0.2.1] - 2026-12-14

### Fixed

* Non-streaming requests no longer return a 502 `bridge_terminated` error when Cursor sent a complete response and the bridge process then exited non-zero. Streaming already returned the answer; both modes now agree.
* When a retryable Cursor error ends a streaming attempt and no retry follows, the response reports Cursor's error instead of a generic bridge failure.
* A new message sent right after a completed reply no longer starts with "⚠ A previous request for this session was still running". The finished bridge is still replaced, silently.

## [0.2.0] - 2026-12-14

### Changed

* Regenerated the Cursor protocol definitions (`proto/agent_pb.ts`, new `proto/aiserver_pb.ts`) from the schema in cursor-agent 2026.12.10. Literal wire tests show that requests, tool replies, tool definitions and checkpoints are byte-for-byte unchanged. Exec requests the old definitions did not know, such as the per-turn MCP state request, still get the same empty reply.
* MCP tool arguments are now decoded as `google.protobuf.Value`, as Cursor sends them. An argument that is not a valid `Value` now fails decoding of the whole message instead of falling back to raw text.
* The package is about 600 kB larger, and loading the definitions without jiti's cache takes about 170 ms longer.
* Exec requests the proxy does not implement get an empty message of their generated result type, from one table (`EMPTY_EXEC_RESULTS`), instead of raw unknown-field bytes or an unrelated `McpResult`. The wire bytes are unchanged.

### Removed

* **Breaking:** the `Args` → `Result` name guess for exec requests the proxy has no reply for. Such requests now get no reply and one warning (`Unhandled exec request "…"`) instead of a possibly misrouted reply. No current Cursor request reaches this path.

## [0.1.0] - 2026-12-14

First release as an independent internal product. The code base starts from the local fork of `@offbynan/pi-cursor-provider` 0.7.1; the version line restarts at 0.1.0. Upstream is a reference, not a compatibility target.

### Changed

* Renamed the package from `@offbynan/pi-cursor-provider` to `pi-cursor-provider` and restarted versioning at 0.1.0. Remove any npm install of the upstream package so the provider is not registered twice.
* This repository loads its own checkout through `.pi/settings.json`, so Pi sessions here dogfood the provider.

### Since the 0.7.1 fork

#### Reliability

* When a new request replaces a still-running bridge, late callbacks and cleanup from the old bridge no longer overwrite the new request's conversation state.
* Report Cursor HTTP error statuses, such as 401, 429 and 503, as failures: an SSE error on streams and a 502 JSON error otherwise. They are no longer shown as empty successful replies.
* Treat a stream that ends without Cursor's Connect end frame as a failure rather than an empty or truncated success. Intentional tool-call pauses are unaffected.
* Retry from the pre-turn checkpoint, including on the first turn, and serve rebuilt blobs, so a retry never replays a partial checkpoint. Retries still happen only before any text, reasoning or tool output reaches Pi.

#### Configuration

* `PI_CURSOR_MAX_BRIDGE_RETRIES=0` now disables transparent retries. Previously `0` fell back to the default. Negative, malformed or out-of-range values use the default of 2.
* `PI_CURSOR_PROVIDER_EXTENSION_DEBUG_FILE` is documented and is re-read on each write, like the proxy log path.

#### Debugging

* The debug timeline now shows retries, retryable connect errors, stall timeouts, missing checkpoints, rejected non-stream tool calls, HTTP error statuses and exec/cleanup warnings, and reads current checkpoint commit fields.
* Older log formats are still read and are listed under "Legacy events" (`legacyCounts` in `--json`). Those event names no longer appear in `notableCounts`.

#### Packaging and documentation

* The package is private and source-distributed: removed `publishConfig` and the `prepublishOnly` hook, and added `npm run smoke:package` for an offline check of a packed archive.
* Reorganized the README around local installation, usage, model selection, configuration, limitations and troubleshooting. The historical upstream comparison moved to `docs/upstream-differences.md`, which is included in the package.

#### Internal

* Split bridge ownership, Connect framing, conversation state and the model catalog out of `proxy.ts` and `index.ts` into `bridge-lifecycle.ts`, `connect-frames.ts`, `conversation-state.ts` and `model-catalog.ts`. Existing exports are re-exported; no behavior change is intended.
* Debug logging for the proxy and extension now shares one logger in `secure-log.ts`.
* Track the Cursor protocol schema in `proto/schema/`, extracted from a pinned cursor-agent build (`npm run proto:extract`). Generation from it is reproducible with pinned `buf` and `protoc-gen-es` (`npm run proto:generate`). The runtime file `proto/agent_pb.ts` is unchanged.
