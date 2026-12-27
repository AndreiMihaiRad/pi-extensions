# Troubleshooting

[README](../README.md) · [Models](models.md) · [Configuration](configuration.md)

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
  cursor-agent is newer than the pinned schema, re-extract (see [Protocol maintenance](PROTOCOL.md)).
  To find a request's name, search the Cursor CLI bundle for the schema string; the matching
  `ExecClientMessage` string gives the result field:

  ```bash
  grep -o '"ExecServerMessage|[^"]*"' "$(dirname "$(readlink -f "$(which cursor-agent)")")/index.js" | tr '|' '\n'
  ```

## Debug log timeline

When `PI_CURSOR_PROVIDER_DEBUG=1` is enabled, the proxy writes timestamped JSONL logs to
`os.tmpdir()` by default. Logs can contain prompts, responses and tool arguments; keep them private.
From the package directory, turn a log into a compact human-readable timeline with:

```bash
npm run debug:timeline -- --latest
npm run debug:timeline -- /path/to/pi-cursor-provider-debug-2026-04-08T14-06-07-565Z-41184.log
```

Add `--json` if you want the parsed summary as JSON instead of formatted text.
