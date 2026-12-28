# Internals

[README](../README.md) · [Providers](providers.md)

How the usage panel schedules requests, handles credentials and stays on screen. You don't need this
to use it.

## Refresh schedule

- The first fetch runs right after session start. After that, each provider is fetched **every 5
  minutes**. A 30 s tick drives the fetches and redraws the countdowns, so a fetch may start up to
  30 s late.
- A failure gets **one** quick retry on the next tick (30–60 s later). If that also fails, the
  provider waits for the next 5-minute fetch. Two outcomes never get a quick retry: a 429
  (`rate limited`) and a configured provider for which Pi returns no key (`not logged in`, no
  request was made).
  `Retry-After` is ignored, and there is no exponential backoff.
- `PI_OFFLINE=1` stops all automatic fetches, including the retry. `/usage-panel refresh` still
  works.
- `/reload`, `/new` and resuming a session each tear down the old panel and mount exactly one new
  one.

## Security and privacy

- Credentials come only from Pi: `ctx.modelRegistry.getProviderAuth(provider)`, resolved again for
  every request. The extension reads no `auth.json` and no files; its only environment input is
  the `PI_OFFLINE` switch. That is why there is no Copilot card: Pi hands out only the Copilot API
  token, which GitHub's usage endpoint rejects.
- `getProviderAuth` is awaited as is: it is Pi's lookup, so the panel adds no deadline of its own,
  and the provider stays in flight until it settles, so a slow lookup never runs twice. The request
  then has its own `FETCH_TIMEOUT_MS` deadline. After session shutdown no request starts.
- The token exists only as a local variable during one request. It is never stored, displayed or
  logged.
- Requests are read-only `GET`s to one of four fixed endpoints (`ALLOWED_URLS`); a token is never
  sent anywhere else. Redirects are refused (`redirect: "error"`).
- The panel shows fixed reason texts only. No response bodies, error messages or account data
  reach the screen.

## Maintenance

- **Code layout:** constants, then pure logic (parsers, formatting, scheduling, rendering), then the
  effectful layer (fetch, session state, overlay mount), then the registering factory. The factory
  starts no timers and makes no requests.
- **Tuning:** named constants at the top of the file: `POLL_MS`, `TICK_MS`, `RETRY_MS`,
  `FETCH_TIMEOUT_MS`, `MANUAL_MIN_GAP_MS`, `PANEL_WIDTH`, `PANEL_MAX_HEIGHT`, `MIN_TERM_COLS`,
  `MIN_TERM_ROWS`, `ANCHOR`, `MARGIN`, `COMMAND`, `SHORTCUT`.
- **Tests:** `npm test` covers the pure
  functions, plus session-level tests that drive the default export with a stubbed `fetch` (logout
  reset and refresh-time reconciliation; shutdown completes the overlay through `done()` exactly once;
  a credential lookup that has not settled, with mocked timers). Node imports the `.ts` file directly
  through type stripping (verified on Node 26).
  The real network, overlay and timers are checked by hand.
- **After a Pi upgrade,** re-check by hand in a real session:
  1. The panel is visible at startup and typing reaches the editor.
  2. `/rtk` opens and closes over the panel, and the panel survives.
  3. `/reload` three times still leaves exactly one panel.

## Known limits

- **The persistent overlay goes against Pi's documented usage.** Pi's TUI docs (`docs/tui.md`,
  "Use custom screens and overlays") treat a `ctx.ui.custom()` overlay as a temporary interaction.
  The docs say to finish it with the completion callback and not to call `OverlayHandle.hide()`.
  This panel stays up for the whole session and is completed through `done()` once at session
  shutdown; it never calls `hide()`. Pi 1.4.0's `done()` removes this overlay, resolves the
  `custom()` promise and disposes the component. A Pi change could still break the long-lived
  overlay. The fallback is to move only `mountPanel()` to `ctx.ui.setWidget()`, a
  compact block above the editor.
- **Exit residue in regular mode:** with `tuiMode: "regular"`, the last frame, including the
  panel, stays above the shell prompt after exit. The default fullscreen mode is clean.
- **Private endpoints:** the Anthropic, OpenAI Codex and OpenCode Go usage endpoints are
  undocumented and may change shape without notice (OpenCode Go's `/zen/go/v1/usage` is in OpenCode's
  console source but not its docs). DeepSeek's `/user/balance` is documented but publishes no rate
  limit. Unknown shapes show `unexpected reply` rather than wrong numbers.
- **Panel space:** the panel covers about 31 columns and up to 16 rows of the transcript's
  top-right corner, and hides below 22 terminal rows. Hide it with `ctrl+alt+u` when needed.
