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
├── tsconfig.json
├── index.ts          default export: the extension factory
├── index.test.mjs
├── README.md         purpose, install, usage, configuration, known limits
└── CHANGELOG.md      starts with ## [Unreleased]
```

Add a package-level `.pi/` or `docs/` only when the package outgrows its README.

`package.json` essentials:

- `name` equals the directory; `private: true`; `type: "module"`; version starts at `0.1.0`.
- `keywords` includes `pi-package`; `pi.extensions` is `["./index.ts"]`.
- `scripts`: `typecheck` (`tsc --noEmit`), `test` (`node --test`), `check` (both). Use Vitest only if
  the tests need it.
- Packages that Pi supplies (`@earendil-works/pi-ai`, `pi-agent-core`, `pi-coding-agent`, `pi-tui`,
  and `typebox`) go in `peerDependencies` as `"*"`, plus `devDependencies` for types. Never in
  `dependencies`: a second copy breaks shared classes and registries.

Copy `tsconfig.json` from `pi-session-autoname`. It enforces erasable TypeScript,
which Pi and plain Node run without a build.

Register the package in two places, or `npm run check` fails: `packages` in the root
`.pi/settings.json` (as `../pi-<name>`) and the table in the root `README.md`.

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
   real credentials or real `~/.pi`.
3. Check that Pi loads it, without a model call:

   ```bash
   echo '{"type":"get_commands"}' | pi --mode rpc --no-session --no-extensions -e ./pi-<name>
   ```

   Look for extension errors on stderr, and for your commands in the reply if it registers any.
4. Try it in a live session after `/reload`. State it as unverified if you could not.
