# pi-extensions

A small collection of extensions for the [Pi](https://pi.dev) coding agent. Each one is independent:
install the ones you like and ignore the rest.

| Extension | What it gives you |
| --- | --- |
| [pi-compact-tools](pi-compact-tools/README.md) | A quieter transcript: one line per tool call, output on demand |
| [pi-cursor-provider](pi-cursor-provider/README.md) | The models of your Cursor subscription, inside Pi |
| [pi-session-autoname](pi-session-autoname/README.md) | Readable session names, taken from your first prompt |
| [pi-session-usage](pi-session-usage/README.md) | The current session's cache hit rate and recorded cost |
| [pi-subscription-usage](pi-subscription-usage/README.md) | A floating panel with subscription limits and balances |
| [pi-visuals](pi-visuals/README.md) | Diagrams in replies, and a viewer for checks, edits and subagents |

## Quick start

You need [Pi](https://pi.dev) and Node.js 22.19 or newer.

```bash
git clone https://github.com/AndreiMihaiRad/pi-extensions.git
cd pi-extensions
npm run setup                      # install the dependencies of every extension
pi install "$PWD/pi-visuals"       # add one extension to your Pi
```

Restart Pi, or run `/reload` in an open session. That's it.

Just curious? Try an extension for a single session, without installing it:

```bash
pi -e ./pi-visuals
```

## Documentation

| I want to… | Read |
| --- | --- |
| Install, update or remove an extension | [Getting started](docs/getting-started.md) |
| Change an extension | [Development](docs/development.md) |
| Build a new one | [Creating an extension](docs/creating-an-extension.md) |
| Let Pi's agents do the work | [Working with agents](docs/working-with-agents.md) |
| Ship a version | [Releasing](docs/releasing.md) |

## Good to know

- Extensions run with your full user permissions. Read the code before you install one, here or
  anywhere else.
- The packages are not published to npm. You install them from a clone, and Pi loads them in place.
  The ones without runtime dependencies also install straight from GitHub; see
  [Getting started](docs/getting-started.md#install-from-github-without-a-clone).

## License

[MIT](LICENSE). `pi-cursor-provider` is a fork and also credits its original author in
[its own license file](pi-cursor-provider/LICENSE).
