# pi-visuals

Diagrams in [Pi](https://pi.dev)'s replies, and a viewer for what happened in your session. It only
displays things: it never changes tools, messages or what the model sees of your conversation.

## Install

From the root of a `pi-extensions` clone:

```bash
npm run setup -- pi-visuals
pi install "$PWD/pi-visuals"
```

## Diagrams in replies

Just ask: "draw the package structure as a tree", or "show this binary search as an array". The model
writes a small `viz` block, and you see a picture:

````markdown
```viz
{"type":"array","values":[1,3,5,8],"pointers":{"lo":0,"mid":1,"hi":3}}
```
````

```text
┌────┬─────┬───┬────┐
│ 1  │  3  │ 5 │ 8  │
└────┴─────┴───┴────┘
  0     1    2   3
  ↑     ↑        ↑
  lo   mid       hi
```

| Type | Good for |
| --- | --- |
| `array` | Lists with pointers, such as search and sort steps |
| `matrix` | Grids and tables of values |
| `bars` | Comparing sizes, counts or timings |
| `tree` | Folders, modules and other hierarchies |
| `memory` | Byte layouts |

The model learns the format from the included `viz-diagrams` skill. A block that is invalid or does not
fit stays visible as JSON.

## The viewer

Open it with `/visuals`, or go straight to a view, such as `/visuals changes`:

| View | Shows | Keys |
| --- | --- | --- |
| `context` | How full the model's context is, with a summary of the other views | |
| `checks` | The agent's Bash commands, with live output and exit status | `←` `→` command, `↑` pause, `End` resume |
| `changes` | Edits per prompt and per finished subagent | `←` `→` entry, `Enter` all diffs |
| `diagrams` | Every `viz` and Mermaid diagram of the conversation | `←` `→` diagram, `s` source |
| `agents` | Subagent runs on a timeline | |

`Tab` and `Shift+Tab` switch views, and `Esc` or `q` closes the viewer. In fullscreen mode you can also
use the mouse: click a tab, a file or a diagram, or scroll with the wheel.

## Known limits

- **Changes is not a Git diff.** It lists the edits made with Pi's `edit` tool, not new files or changes
  made by shell commands. Use `git diff` for the complete picture.
- **Checks and Agents start empty** when you open or reload a session. Your own `!` commands are not
  listed.
- **Subagent information needs `pi-subagents`.** Bash commands of subagents are not shown.
- **The viewer needs the interactive terminal.** In other modes, `/visuals` reports only the context
  estimate.

[Details and limits](docs/details.md) has the exact rules, block fields and size limits.
