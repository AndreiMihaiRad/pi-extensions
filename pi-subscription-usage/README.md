# pi-subscription-usage

See how much of your subscriptions you have used, without leaving [Pi](https://pi.dev). A small panel
in the top-right corner shows each usage limit or monthly spend limit as a bar, and your DeepSeek
balance.

```text
╭────────────────────────────╮
│ Claude                     │
│ 5h ━━╸───────────────  13% │
│ 7d ╸─────────────────   2% │
│ ━━━━━────────────────  24% │
│ OpenAI                     │
│ 7d ━━━━━━━━╸─────────  46% │
│ OpenCode Go                │
│ 5h limited            100% │
│ 7d ━━━━━━━━╸─────────  46% │
│ mo ━━━━━━━━━━━━━━╸───  81% │
│ DeepSeek                   │
│ bal   $12.34               │
╰────────────────────────────╯
```

## Install

From the root of a `pi-extensions` clone:

```bash
pi install "$PWD/pi-subscription-usage"
```

## Set up your providers

There is nothing else to configure. A card appears for every provider that Pi is logged in to, in
this order:

| Card | How to log in |
| --- | --- |
| Claude | `/login anthropic` |
| OpenAI | `/login openai-codex` (ChatGPT subscription; a plain `openai` login does not count) |
| OpenCode Go | An API key in Pi, or `OPENCODE_API_KEY` |
| DeepSeek | An API key in Pi, or `DEEPSEEK_API_KEY` |

A new card shows up within 30 seconds. If it doesn't, run `/reload`.

## Use

| Control | Effect |
| --- | --- |
| `Ctrl+Alt+U` or `/usage-panel` | Hide or show the panel |
| `/usage-panel show`, `/usage-panel hide` | Show or hide it explicitly |
| `/usage-panel refresh` | Fetch now, at most once every 30 seconds per provider |

The panel updates every 5 minutes and never takes the keyboard focus. It hides while the terminal is
narrower than 100 columns or shorter than 22 rows.

## Read the panel

A row with a `5h`, `7d` or `mo` label is a usage window; a bar without a label is the monthly spend
or credit limit of a company plan (Claude, OpenAI). Green is below 50%, yellow below 80%, and red is
80% or more.

| You see | It means |
| --- | --- |
| `stale 12m` | The last update failed or is old. The numbers are from 12 minutes ago |
| `limited` | You have reached this limit |
| `no limit` | Your plan reports a monthly spend but no limit for it |
| `no data yet` | The first update is still running |
| `not logged in`, `login rejected` | Log in to that provider again |
| `rate limited` | The provider asked to slow down. The panel tries again later |
| `unavailable` | Network problem, or the provider is down |
| `unexpected reply` | The provider changed its format, so the extension needs an update |
| `no balance`, `no USD balance` | DeepSeek reports no usable balance, or none in USD |

## Privacy

- Pi supplies your login for each request. The extension never stores, shows or logs it.
- Requests only read usage data, and go only to the provider itself.
- `PI_OFFLINE=1` turns off automatic updates.

## Known limits

- The panel covers part of the transcript. Hide it with `Ctrl+Alt+U` when it is in the way.
- Except for DeepSeek, the providers don't document these endpoints and may change them at any time.
- There is no GitHub Copilot card: the token Pi hands out is not accepted by GitHub's usage
  endpoint, and the extension reads no credential file of its own.
- The panel exists only in the interactive terminal, not in print, JSON or RPC mode.
- In Pi's regular (not fullscreen) mode, the last panel stays visible above the prompt after you exit.

## Documentation

- [Providers](docs/providers.md): endpoints, and how to add a provider
- [Internals](docs/internals.md): refresh schedule, security, code layout and manual checks
