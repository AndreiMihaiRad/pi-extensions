# pi-cursor-provider

Use the models of your [Cursor](https://cursor.com) subscription (Claude, GPT, Gemini, Grok, Kimi and
Composer) in [Pi](https://pi.dev).

- Log in with your browser; no API key needed
- Your account's models appear in Pi's `/model` picker, with Pi's reasoning levels
- Works with Pi's own tools, image input and compaction
- Retries short Cursor outages, and reports real failures clearly

## Requirements

- Pi 1.12 or newer. Old installations under the `@mariozechner` namespace are not supported
- Node.js 22.19 or newer
- An active Cursor subscription

## Install

From the root of a `pi-extensions` clone:

```bash
npm run setup -- pi-cursor-provider
pi install "$PWD/pi-cursor-provider"
```

If you used the upstream npm package, remove it first, so that the provider is not registered twice:
`pi remove npm:@offbynan/pi-cursor-provider`.

## Use

```text
/login cursor     log in through the browser
/model            pick a Cursor model
```

The reasoning level you set in Pi selects the matching Cursor variant. For example, `gpt-5.4` at
`high` uses Cursor's `gpt-5.4-high`. [Models](docs/models.md) explains the details.

## Know before you use it

- **Privacy:** Cursor marks some models, such as Fable, as `NO ZDR` (no zero data retention). The
  labels stay visible in the picker. The ghost mode header that the provider sends is not a retention
  guarantee either. Check your organization's policy before you send sensitive material.
- **Costs are estimates**, not a Cursor invoice.
- **Context windows are estimates** per model family.
- **A listed model may not work.** Cursor can list models that your account cannot use.
- **Restarting Pi** drops Cursor's saved conversation state. The next request rebuilds it from Pi's
  message history.
- **Non-streaming requests** cannot use tools.

## How it works

```mermaid
flowchart LR
  Pi -->|OpenAI format| Proxy["Local proxy<br/>127.0.0.1"]
  Proxy --> Bridge[HTTP/2 bridge]
  Bridge -->|Cursor protocol| Cursor[Cursor API]
```

The extension starts a small proxy on your machine. It translates between the OpenAI format that Pi
speaks and Cursor's own protocol, and makes the model use Pi's tools instead of Cursor's.

## Security

- The proxy listens only on `127.0.0.1` and requires a random token that changes on every start. Your
  Cursor login is never used as that token.
- Requests from browsers, with unexpected hosts or with oversized bodies are rejected.
- This is not a sandbox: code that already runs as your user has the same access as you.
- Debug logging is off by default. Its logs can contain prompts, responses and tool arguments, so keep
  them private. Only your user can read the files.

## Documentation

| Guide | For |
| --- | --- |
| [Models](docs/models.md) | Names, reasoning effort, context windows and pricing |
| [Configuration](docs/configuration.md) | Timeouts, retries, debug logs and other environment variables |
| [Troubleshooting](docs/troubleshooting.md) | Error messages and slow responses |
| [Development](docs/DEVELOPMENT.md) | Checks, live tests and schema generation |
| [All documentation](docs/README.md) | Architecture, protocol, releases and the task board |

## Credits

An internal product that began as a fork of
[offbynan/pi-cursor-provider](https://github.com/offbynan/pi-cursor-provider) 0.7.0 (commit `a89ac0f`),
itself forked from [ndraiman/pi-cursor-provider](https://github.com/ndraiman/pi-cursor-provider). See the
[differences from upstream](docs/upstream-differences.md). The OAuth flow and gRPC proxy are adapted
from [opencode-cursor](https://github.com/ephraimduncan/opencode-cursor) by Ephraim Duncan.
