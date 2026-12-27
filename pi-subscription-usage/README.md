# pi-subscription-usage

Shows a small floating box in the top-right corner of the Pi
TUI. It lists how much of each subscription's rate-limit windows you have used and when each window
resets, plus your DeepSeek USD balance.

```text
╭────────────────────────────╮
│ Claude                     │
│ 5h   18% 4h04m             │
│ 7d    4% 3d07h             │
│ OpenAI                     │
│ 7d   19% 5d12h             │
│ OpenCode Go                │
│ 5h    5% 4h38m             │
│ 7d   46% 3d09h             │
│ mo   41% 21d05h            │
│ DeepSeek                   │
│ bal   $12.34               │
╰────────────────────────────╯
```

Providers covered today, in card order: **Anthropic** (Claude subscription, Pi provider
`anthropic`), **OpenAI Codex** (ChatGPT subscription, Pi provider `openai-codex`), **OpenCode Go**
(Go subscription, Pi provider `opencode-go`) and **DeepSeek** (USD balance, Pi provider `deepseek`).
Only providers Pi reports as configured get a card. Endpoint and payload details are in
[docs/providers.md](docs/providers.md). That page also covers how to
add a provider.

## Install

```bash
pi install /path/to/pi-extensions/pi-subscription-usage
```

## Usage

| Control | Effect |
| --- | --- |
| `/usage-panel` or `/usage-panel toggle` | Hide or show the panel |
| `/usage-panel show` / `/usage-panel hide` | Set the visibility explicitly |
| `/usage-panel refresh` | Fetch now. Skips a provider that is already fetching or was fetched under 30 s ago, and says which |
| `ctrl+alt+u` | Same as toggle |

- **Which cards show:** a provider with no login or key in Pi has **no card and makes no request**.
  Log in to Anthropic (`/login anthropic`) or OpenAI Codex (`/login openai-codex`), or give Pi an
  OpenCode Go or DeepSeek API key (stored, or `OPENCODE_API_KEY` / `DEEPSEEK_API_KEY` in the
  environment), and the card appears on the next 30 s tick or `/usage-panel refresh`. A plain
  `openai` login does not count for the OpenAI card. With no configured provider the panel is not
  drawn, and refresh says `usage panel: no providers configured`. A login made mid-session may
  only be seen after `/reload`.
- The panel appears **only in interactive TUI mode** (`ctx.mode === "tui"`). Print (`-p`), JSON
  and RPC runs and subagent children start nothing: no panel, no timers, no requests.
- It hides itself while the terminal is narrower than **100 columns** or shorter than **20 rows**.
  It returns when the terminal is resized.
- The panel never takes focus (`nonCapturing`), so typing always goes to the editor. Modal
  overlays such as `/rtk` open above it, and the panel stays put.

## Reading the panel

- **Rows:** window label, percent used, then time until reset (`37m`, `2h14m`, `4d03h`, `now`).
  OpenCode Go uses `5h`, `7d` and `mo` (monthly). A window the provider reports as rate-limited
  ends with `limited`. DeepSeek shows one `bal` row with the USD amount, or `no balance` after the
  amount when DeepSeek says the account is unavailable.
- **Colour of the percent:** green below 50 %, yellow below 80 %, red at 80 % and above, and red
  for a `limited` window. A balance is green, or red with `no balance`. Titles use the accent
  colour.
- **`stale <age>` on a title:** the latest fetch failed or the data is over 10 min old. The last
  good numbers stay visible. `<1m` means under a minute old.
- **Messages when there is no data:**

| Message | Meaning / action |
| --- | --- |
| `no data yet` | First fetch still running |
| `not logged in` | Pi lists the provider as configured but returned no key. Log in again |
| `login rejected` | HTTP 401/403: the login expired or was revoked. Log in again |
| `rate limited` | HTTP 429 from the usage endpoint. Waits for the next regular fetch |
| `unavailable` | Network error, timeout (10 s) or other HTTP error |
| `unexpected reply` | The endpoint answered but with no recognised fields. See the provider page |
| `no balance` | DeepSeek reports the account as not available (after the amount, or alone when there is no USD amount) |
| `no USD balance` | DeepSeek's reply has no `USD` entry; other currencies are never shown |
| `limited` (end of a row) | OpenCode Go reports that window as rate-limited |

## Refresh schedule

- The first fetch runs right after session start. After that, each provider is fetched **every 5
  minutes**. A 30 s tick drives the fetches and redraws the countdowns, so a fetch may start up to
  30 s late.
- A failure other than 429 gets **one** quick retry on the next tick (30–60 s later). If that also
  fails, the provider waits for the next 5-minute fetch. A 429 never gets a quick retry.
  `Retry-After` is ignored, and there is no exponential backoff.
- `PI_OFFLINE=1` stops all automatic fetches, including the retry. `/usage-panel refresh` still
  works.
- `/reload`, `/new` and resuming a session each tear down the old panel and mount exactly one new
  one.

## Security and privacy

- Credentials come only from Pi: `ctx.modelRegistry.getProviderAuth(provider)`, resolved again for
  every request. The extension reads no `auth.json` and no files; its only environment input is
  the `PI_OFFLINE` switch.
- The token exists only as a local variable during one request. It is never stored, displayed or
  logged.
- Requests are read-only `GET`s to the provider's own host. Redirects are refused (`redirect:
  "error"`).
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
  reset and refresh-time reconciliation; shutdown completes the overlay through `done()` exactly once). Node imports the `.ts` file directly through type stripping (verified on Node 26).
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
- **Panel space:** the panel covers about 31 columns of the transcript's top-right corner. Hide it
  with `ctrl+alt+u` when needed.
