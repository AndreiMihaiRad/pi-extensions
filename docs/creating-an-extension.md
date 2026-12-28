# Creating an extension

This guide takes you from an empty folder to a working `/hello` command.

> **Prefer to delegate?** Run `/new-extension pi-hello says hello` in Pi, and the
> [agents](working-with-agents.md) do all of this for you.

First check that you need one: a Pi setting, prompt template or skill may already do the job.

## 1. Copy the skeleton

`pi-session-autoname` is a good starting point, because it is small and has no runtime dependencies.
From the repository root:

```bash
mkdir pi-hello
cp pi-session-autoname/{package.json,tsconfig.json,LICENSE} pi-hello/
```

In `pi-hello/package.json`, change `name` to `pi-hello` (it must match the folder) and update
`description`. Keep the version at `0.1.0`.

## 2. Write the extension

`pi-hello/index.ts`:

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("hello", {
    description: "Say hello",
    handler: async (args, ctx) => {
      ctx.ui.notify(`Hello, ${args || "world"}!`, "info");
    },
  });
}
```

## 3. Try it

```bash
pi -e ./pi-hello
```

Type `/hello Ada`. After an edit, run `/reload`.

## 4. Add a test

`pi-hello/index.test.mjs`:

```js
import assert from "node:assert/strict";
import { test } from "node:test";
import extension from "./index.ts";

test("greets by name", async () => {
  const commands = new Map();
  extension({ registerCommand: (name, command) => commands.set(name, command) });

  const messages = [];
  await commands.get("hello").handler("Ada", { ui: { notify: (text) => messages.push(text) } });

  assert.deepEqual(messages, ["Hello, Ada!"]);
});
```

A small fake `pi` object like this one is usually enough. Tests must not use the network or your
real `~/.pi` folder.

## 5. Make it part of the repository

1. Add a `README.md`: what it does, how to install and use it, and its known limits.
2. Add a `CHANGELOG.md` with your first entry under `## [Unreleased]`.
3. Add `"../pi-hello"` to `packages` in `.pi/settings.json`.
4. Add a row to the table in the root `README.md`.
5. If the package has no runtime `dependencies`, add `"pi-hello/index.ts"` to `pi.extensions` in
   the root `package.json`, so people can install it from GitHub without a clone. A package with
   dependencies stays out: that install runs `npm install` at the top level only.
6. Install and check:

   ```bash
   cd pi-hello && npm install && cd ..
   npm run check -- pi-hello
   ```

If you forget one of these, `npm run check` tells you which.

## Tips

- **Only register things in the main function.** Start timers, processes and connections in
  `session_start` or on first use, and stop them in `session_shutdown`.
- **Fail quietly when the feature is cosmetic.** It should never interrupt someone's work.
- **Remember that Pi also runs without a terminal UI.** Check `ctx.mode === "tui"` before you draw.
- **Let Pi provide its own packages.** `@earendil-works/*` and `typebox` belong in
  `peerDependencies`, never in `dependencies`.

The [Pi documentation](https://pi.dev) covers the full extension API, and
[the pi-extension skill](../.pi/skills/pi-extension/SKILL.md) has this repository's complete
conventions.
