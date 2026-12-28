# Getting started

## Before you start

- [Pi](https://pi.dev), installed and logged in to a model provider
- Node.js 22.19 or newer
- Git

## Install

Clone the repository and install the dependencies once:

```bash
git clone https://github.com/AndreiMihaiRad/pi-extensions.git
cd pi-extensions
npm run setup
```

Then add the extensions you want:

```bash
pi install "$PWD/pi-compact-tools"
pi install "$PWD/pi-visuals"
```

Restart Pi, or run `/reload` in an open session. `pi list` shows what is installed.

Pi loads the extensions straight from your clone, so keep the folder where it is.

## Install from GitHub, without a clone

The extensions without runtime dependencies (`pi-compact-tools`, `pi-session-autoname`,
`pi-session-usage` and `pi-subscription-usage`) also install straight from GitHub. Add an entry like
this to `packages` in `~/.pi/agent/settings.json`, or in a project's `.pi/settings.json` to share it
with everyone who works there:

```json
{
  "source": "git:github.com/AndreiMihaiRad/pi-extensions@<full 40-character commit hash>",
  "extensions": ["pi-session-autoname/index.ts", "pi-session-usage/index.ts"]
}
```

List the extensions you want under `extensions`; leave the key out to get all four. Pin a full
commit hash, not a tag or branch, so nothing changes until you move the pin. Pi clones the
repository on the next start.

After that, Pi reuses the existing checkout as it is: moving the pin in `settings.json` changes
nothing by itself. After the pin moves, each user runs this once (for a project's
`.pi/settings.json`, in that project), then restarts Pi:

```bash
pi update git:github.com/AndreiMihaiRad/pi-extensions
```
`pi-cursor-provider` and `pi-visuals` need their own dependencies, so install those from a clone.

## First things to try

| Extension | Try this |
| --- | --- |
| pi-compact-tools | Ask Pi to read a file, then press `Ctrl+O` to expand the result |
| pi-cursor-provider | `/login cursor`, then `/model` |
| pi-session-autoname | Start a session, send a prompt, then look at `/resume` |
| pi-session-usage | `/session-usage` after a few prompts |
| pi-subscription-usage | `/usage-panel` hides and shows the panel |
| pi-visuals | Ask for "a bar chart of the file sizes here", or open `/visuals` |

## Try without installing

```bash
pi -e ./pi-visuals
```

This loads the extension for one session only.

## Update

```bash
git pull
npm run setup
```

Then restart Pi. Each package's `CHANGELOG.md` lists what changed. For a GitHub install, move the
pinned commit hash instead, then run `pi update git:github.com/AndreiMihaiRad/pi-extensions` as
above.

## Remove

```bash
pi remove "$PWD/pi-visuals"
```

## Something is not working

| Symptom | Fix |
| --- | --- |
| Pi cannot find a module when it starts | Run `npm run setup` in the clone |
| An extension does not appear | Check `pi list`, then restart Pi |
| Every extension disappeared | The clone was moved or deleted. Install again from the new path |
| Tools or commands are registered twice | Remove other copies, such as an old one in `~/.pi/agent/extensions/` |
| The usage panel is missing | The terminal must be at least 100 columns wide and 24 rows high |

For problems with Cursor models, see
[pi-cursor-provider troubleshooting](../pi-cursor-provider/docs/troubleshooting.md).
