# Configuration

[README](../README.md) · [Models](models.md) · [Troubleshooting](troubleshooting.md)

The defaults suit most setups. To change them, set these environment variables before starting Pi.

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
