# Subscription usage panel — providers

Reference for each provider the [subscription usage panel](../README.md) supports, and
the checklist for adding one. The Anthropic, OpenAI Codex and OpenCode Go usage endpoints are
**private and undocumented**; DeepSeek's balance endpoint is documented. The Anthropic and Codex
window shapes were verified live on 2026-10-08, and their corporate spend shapes on 2026-11-10. The
OpenCode Go and DeepSeek shapes come from the providers' source and docs.

There is no GitHub Copilot card: `getProviderAuth("github-copilot")` returns the Copilot API token,
which GitHub's usage endpoint rejects, and the panel takes credentials only from Pi.

## Common contract

Every provider follows the same rules:

- **Credentials:** `ctx.modelRegistry.getProviderAuthStatus(id).configured` decides whether the
  provider is set up. **An unconfigured provider gets no card and makes no request**; it is checked
  at session start and first thing in every fetch attempt (each 30 s tick and each manual refresh),
  so a login made later shows the card on the next tick or refresh. With no configured provider the
  panel is not drawn at all. The token comes from `(await getProviderAuth(id)).auth.apiKey`,
  fetched again for every request. Nothing is read from disk. Configured but no key → the card
  shows `not logged in`.
- **Request:** one `GET` with `Authorization: Bearer <token>`, `Accept: application/json`, a 10 s
  deadline and `redirect: "error"`. `getProviderAuth` is Pi's own lookup and gets no deadline from
  the panel: the provider stays in flight until it settles, so a slow lookup is never started
  twice. After session shutdown no request starts. The URL must be one of the four endpoints below
  (`ALLOWED_URLS`); anything else is `unavailable` without a request.
- **HTTP mapping:** 401/403 → `login-rejected`; 429 → `rate-limited`; any other non-2xx or network
  error → `unavailable`; invalid JSON or no usable window, spend or balance → `bad-payload`.
- **Parsing:** read known keys only. Clamp percents to 0–100, drop non-finite numbers, and skip a
  window that has no usable percent. If no window, spend or balance is left, the result is
  `bad-payload`.
- **Output:** a `UsageSnapshot` holding a list of `{ label, usedPercent, resetsAtMs?, limited? }`
  windows, optionally a monthly `spend` (`{ used, limit?, usedPercent?, unit: "USD" | "credits",
  resetsAtMs? }`, `usedPercent` only when `limit` > 0) and optionally a `balance`
  (`{ currency: "USD", amount?, available }`).
- **Rows:** a window row is the label (`padEnd(2)`), a bar and the percent (`padStart(4)`) inside
  28 columns. The bar takes what the rendered label leaves, so a longer label such as Codex's
  `primary` / `secondary` fallback gets a shorter bar and keeps the exact percent. The bar is drawn in half
  cells (`━` full, `╸` half, `─` track) from the shown percent; a non-zero percent gets at least a
  half cell, and below 3 cells the bar is left out. A `limited` window shows `limited` in place of
  the bar while it has room (7 cells). The spend row has no label and a 3-cell wider bar;
  `no limit` (spend without a limit) replaces it. Reset times are parsed but not
  shown. A balance renders as one row, `bal` + `$12.34` (`padStart(8)`), followed by `no balance`
  when the provider says the account is not available. A snapshot with a balance and no USD
  amount shows `no USD balance` (`no balance` when also unavailable).

## Anthropic — `anthropic` (card "Claude")

| Item | Value |
| --- | --- |
| Endpoint | `GET https://api.anthropic.com/api/oauth/usage` |
| Extra header | `anthropic-beta: oauth-2025-04-20` |
| Login | `/login anthropic` (subscription OAuth) |
| Parser | `parseAnthropicUsage` |

```json
{ "five_hour": { "utilization": 18, "resets_at": "2026-10-08T22:00:00Z" },
  "seven_day": { "utilization": 4,  "resets_at": "2026-10-12T05:00:00Z" },
  "spend": { "used":  { "amount_minor": 31225,  "exponent": 2, "currency": "USD" },
             "limit": { "amount_minor": 135000, "exponent": 2, "currency": "USD" } } }
```

- `five_hour` → `5h` and `seven_day` → `7d`. `utilization` is a percent, and `resets_at` is an ISO
  timestamp. Other buckets are ignored.
- `spend.used` / `spend.limit` are the monthly spend of a company plan, in minor units
  (`amount_minor / 10^exponent`, exponent 0–6, `USD` only). A company plan reports both windows as
  `null`. The reply has no reset time; the spend limit resets at the start of the next UTC month,
  which is the reset kept.
- This endpoint returns 429 readily, which is why the panel polls every 5 minutes with no quick
  retry after a 429.

## OpenAI Codex — `openai-codex` (card "OpenAI")

| Item | Value |
| --- | --- |
| Endpoint | `GET https://chatgpt.com/backend-api/wham/usage` |
| Extra header | `ChatGPT-Account-Id: <id>` when the token carries one |
| Login | `/login openai-codex` (ChatGPT subscription). A plain `openai` login is not used |
| Parser | `parseCodexUsage`; account id from `codexAccountId` |

```json
{ "plan_type": "plus",
  "rate_limit": {
    "primary_window":   { "used_percent": 19, "limit_window_seconds": 604800, "reset_at": 1760400000 },
    "secondary_window": null },
  "spend_control": { "individual_limit": { "limit": "34000", "used": "361.73", "reset_at": 1796083201 } } }
```

- Reads `rate_limit.primary_window` and `rate_limit.secondary_window`. `used_percent` is a percent,
  and `reset_at` is in epoch **seconds**.
- The label comes from `limit_window_seconds` through `windowLabel` (`18000` → `5h`, `604800` →
  `7d`). It falls back to `primary` or `secondary`.
- The account id is the `https://api.openai.com/auth`.`chatgpt_account_id` claim of the JWT
  access token. The JWT is decoded locally, the same way Pi does it, and never verified or logged.
- A plan may report only one window. On 2026-10-08 only a `7d` window was reported. Plans in
  `CODEX_WEEKLY_ONLY_PLANS` (`prolite`, ChatGPT Pro $100) show only windows of 7 days or longer,
  unless that would leave none.
- `spend_control.individual_limit` is the credit limit of a company plan: `used` and `limit` are
  decimal strings or numbers, `reset_at` epoch seconds. A company plan reports `rate_limit: null`.

## OpenCode Go — `opencode-go` (card "OpenCode Go")

| Item | Value |
| --- | --- |
| Endpoint | `GET https://opencode.ai/zen/go/v1/usage` (**undocumented**) |
| Extra header | none; `Authorization: Bearer <OpenCode Go API key>` only |
| Login | A stored Pi API key for provider `opencode-go`, or `OPENCODE_API_KEY` in the environment (Pi's own lookup) |
| Parser | `parseOpenCodeGoUsage` |

```json
{ "usage": {
    "rolling": { "status": "ok", "percent": 5,  "resetsAt": "2026-09-19T19:10:07.880Z" },
    "weekly":  { "status": "ok", "percent": 46, "resetsAt": "2026-09-21T00:00:00.880Z" },
    "monthly": { "status": "ok", "percent": 41, "resetsAt": "2026-10-08T05:27:23.880Z" } } }
```

- `rolling` → `5h`, `weekly` → `7d`, `monthly` → `mo`. `percent` is the **used** percent;
  `resetsAt` is an ISO timestamp. `status: "rate-limited"` marks the window `limited`; any other
  status is ignored. Other keys are ignored.
- The route is present in OpenCode's console source but is **not in the official Go docs**. It may
  change without notice; an unknown shape shows `unexpected reply`, never wrong numbers. No cookie
  or browser session is used. Upstream has reported a false 403 for active subscribers (OpenCode
  issue #49020), which this card shows as `login rejected`.

## DeepSeek — `deepseek` (card "DeepSeek")

| Item | Value |
| --- | --- |
| Endpoint | `GET https://api.deepseek.com/user/balance` (documented) |
| Extra header | none; `Authorization: Bearer <DeepSeek API key>` only |
| Login | A stored Pi API key for provider `deepseek`, or `DEEPSEEK_API_KEY` in the environment (Pi's own lookup) |
| Parser | `parseDeepSeekBalance` |

```json
{ "is_available": true,
  "balance_infos": [
    { "currency": "CNY", "total_balance": "110.00", "granted_balance": "10.00", "topped_up_balance": "100.00" },
    { "currency": "USD", "total_balance": "12.34",  "granted_balance": "0.00",  "topped_up_balance": "12.34" } ] }
```

- The panel uses the first `balance_infos` entry whose `currency` is exactly `USD`; other
  currencies are never shown. `total_balance` must be a decimal string (`/^-?\d+(\.\d+)?$/`) or
  a finite number; anything else is `bad-payload`. A negative amount shows as `$0.00`.
- `is_available: false` shows the amount followed by `no balance`. No `USD` entry shows
  `no USD balance`. The card has no windows.
- DeepSeek publishes no rate limit or cost statement for this endpoint. The panel polls it every
  5 minutes like the others; a 429 shows `rate limited` with the last balance marked `stale`.

## Adding a provider

Providers are descriptors in the `PROVIDERS` list of `index.ts`; there is
no plugin registry. Adding one touches these places:

1. **Identity:** add the Pi provider id to `ProviderId` and the card title to `CardTitle`.
2. **Parser:** add a pure `parse<Name>Usage(json, nowMs): UsageSnapshot | undefined` that follows
   the common contract. Export it for tests.
3. **Descriptor:** add one entry to `PROVIDERS` — `{ id, title, url, extraHeaders?, parse }`. The
   list order is the card order. Add the URL constant next to the others and to `ALLOWED_URLS`.
   The token always comes from `getProviderAuth`. `extraHeaders(token)` must be pure, return a
   fresh object and never keep the token. Nothing else in the file names a provider id or title.
4. **Tests:** add parser cases to `index.test.mjs` for a valid payload,
   missing keys, a non-finite number and a percent outside 0–100. Re-run `npm run check`.
5. **Height:** the panel is capped at `PANEL_MAX_HEIGHT` = 16 lines, which includes the 2 border
   lines, so 14 body lines. The four cards use at most 4 + 4 + 4 + 2 = 14 (Claude: 2 windows and
   spend; OpenAI: 2 windows and spend; OpenCode Go: 3 windows; DeepSeek: balance; each is a title
   plus its rows). A fifth card needs a higher cap and a higher `MIN_TERM_ROWS` (cap + 6); the
   four-card worst-case test asserts exactly 16 lines.
6. **Docs:** add a section above and update the provider list in
   [README.md](../README.md).
7. **Verify live:** run with a real login. Check the card, `/usage-panel refresh`, and that the
   card disappears when the provider is logged out.
