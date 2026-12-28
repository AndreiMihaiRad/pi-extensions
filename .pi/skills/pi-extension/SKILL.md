---
name: pi-extension
description: Use when creating a Pi extension package in this repository, or when a change depends on the Pi extension API (events, tools, commands, UI, providers, packaging).
---

# Pi extension development

## Check the API first

The API changes between releases. Read the docs of the installed Pi, not memory:

```bash
PI_PKG=~/.pi/agent/install/releases/$(cat ~/.pi/agent/install/current-version)/node_modules/@earendil-works/pi-coding-agent
ls "$PI_PKG/docs" "$PI_PKG/examples/extensions"
```

| Need | Read |
| --- | --- |
| Events, tools, commands, state | `docs/extensions.md` (long: grep the heading first) |
| Manifest, dependencies, local installs | `docs/packages.md` |
| Model providers | `docs/custom-provider.md` |
| Custom UI | `docs/tui.md` |
| Working code | the closest match in `examples/extensions/` |

Before building, check whether a setting, prompt template or skill already does the job.

## Package layout

```text
pi-<name>/
├── package.json
├── package-lock.json
├── LICENSE          MIT, copied from the root
├── tsconfig.json
├── index.ts          default export: the extension factory
├── index.test.mjs
├── README.md         purpose, install, usage, configuration, known limits
└── CHANGELOG.md      starts with ## [Unreleased]
```

Add a package-level `.pi/` or `docs/` only when the package outgrows its README.

`package.json` essentials:

- `name` equals the directory; `private: true`; `license: "MIT"`; `type: "module"`; version starts at `0.1.0`.
- `keywords` includes `pi-package`; `pi.extensions` is `["./index.ts"]`.
- `scripts`: `typecheck` (`tsc --noEmit`), `test` (`node --test`), `check` (both). Use Vitest only if
  the tests need it.
- Packages that Pi supplies (`@earendil-works/pi-ai`, `pi-agent-core`, `pi-coding-agent`, `pi-tui`,
  and `typebox`) go in `peerDependencies` as `"*"`, plus `devDependencies` for types. Never in
  `dependencies`: a second copy breaks shared classes and registries.

Copy `tsconfig.json` from `pi-session-autoname`. It enforces erasable TypeScript,
which Pi and plain Node run without a build.

Register the package in two places, or `npm run check` fails: `packages` in the root
`.pi/settings.json` (as `../pi-<name>`) and the table in the root `README.md`. A package with no
runtime `dependencies` also goes in `pi.extensions` of the root `package.json` (as
`pi-<name>/index.ts`), and one with dependencies must stay out of it; `npm run check` enforces both.

## Code rules

- The factory only registers things. It can run without a session, so start processes, sockets,
  watchers and timers in `session_start` or on first use, and close them in an idempotent
  `session_shutdown` handler.
- An optional or cosmetic feature must not break a turn: catch its errors and degrade. Failures the
  user or model must act on are reported, not swallowed.
- Terminal UI only when `ctx.mode === "tui"`. Check `ctx.hasUI` before opening dialogs. Behavior in
  print and RPC modes must be deliberate.
- Get model credentials through `ctx.modelRegistry`; do not read `auth.json`.
- Pass `ctx.signal` to long work so that cancelling works. Truncate large tool output.
- Do not reuse `ctx` or `pi` after a session is replaced; see "Session replacement lifecycle and
  footguns" in `docs/extensions.md`.

## Testing

1. Export pure logic and test it directly.
2. Test wiring by calling the factory with a small fake `pi` that records handlers. No network,
   real credentials or real `~/.pi`. To consume another package's events, first record a real run
   with a throwaway extension that logs them, and base the fixtures on that. Types do not show the
   order of events or which ones are provisional.
3. Check that Pi loads it, without a model call:

   ```bash
   echo '{"type":"get_commands"}' | pi --mode rpc --no-session --no-extensions -e ./pi-<name>
   ```

   Look for extension errors on stderr, and for your commands in the reply if it registers any.
4. If it has a UI, do the live terminal check below. State it as unverified if you could not.

### Live terminal check

Run Pi in its own tmux server, with only this extension and no model calls. From the root:

```bash
T="tmux -L pi-try -f /dev/null"; W=$(mktemp -d)
$T new-session -d -s try -x 110 -y 40 \
  "cd $W && pi -ne -nc --no-mcp --offline --no-session -e $PWD/pi-<name> 2>$W/err"
sleep 5; $T list-panes -a -F '#{session_name} #{pane_current_command} #{pane_current_path}'; echo "W=$W"; cat $W/err
```

Keep `-f /dev/null`: without it, the user's tmux plugins can restore their saved sessions into this
server, and your keystrokes land in a real shell. Go on only if there is exactly one pane, `try`, in
the temporary directory and running Pi (`node` or `pi`). Shell variables do not survive between tool
calls, so set `T` and `W` again each time. Make one call at a time: parallel calls type into the same
pane and spoil each other's captures.

```bash
T="tmux -L pi-try -f /dev/null"; W=<printed path>
$T send-keys -t try -l '/<command>'; $T send-keys -t try Enter; sleep 1; $T capture-pane -t try -p
$T send-keys -t try Tab; sleep 1; $T capture-pane -t try -p -e    # key names go without -l; -e keeps colors
$T resize-window -t try -x 60; sleep 1; $T capture-pane -t try -p
cat $W/err; $T kill-server; rm -rf "$W"    # always, when done
```

To show past messages, replace `--no-session` with `--session <file>` and a hand-made session. To
trigger tool calls, add `-e` with a throwaway extension that registers a provider whose
`streamSimple` returns scripted messages. A check that needs real model calls costs money: ask first.
