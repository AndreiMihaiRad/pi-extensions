# pi-visuals

Draws `viz` diagrams inline and adds `/visuals`, a viewer for what happened in the session.
Display only: it never changes tools, messages or model context.

## Install

```bash
npm run setup -- pi-visuals                       # from the repository root
pi install /path/to/pi-extensions/pi-visuals
```

`lovely-mermaid`, the library Pi itself uses for Mermaid, is a runtime dependency, so run setup first.

## Inline diagrams

A finished reply can contain a `viz` block with one JSON object:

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

| `type` | Fields | When narrow |
| --- | --- | --- |
| `array` | `values`, optional `pointers` (name to index) | One item per row |
| `matrix` | `rows` | No borders |
| `bars` | `bars` of `label`, `value` | Bars under their labels |
| `tree` | `root` of `label`, optional `children` | Source |
| `memory` | `fields` of `offset`, `size`, `name`, optional `value` | Stacked, gaps still marked |

Invalid blocks, blocks that do not fit, and blocks inside lists or quotes stay as JSON. Limits: 16 KiB,
128 items, 12 tree levels, 40 bar cells and 4 GiB of memory range. The bundled `viz-diagrams` skill
teaches the model the format; it adds one description to the context.

## /visuals

`/visuals [context|checks|changes|diagrams|agents]`; without an argument it opens `context`.

| View | Shows | Keys |
| --- | --- | --- |
| `context` | Pi's context estimate, `high` from 80%, and totals of the other views | |
| `checks` | The agent's Bash calls with live output, status and exit code | `←` `→` command, `↑` pause, `End` resume |
| `changes` | Edits per prompt, by file | `←` `→` prompt, `Enter` all diffs |
| `diagrams` | `viz` and Mermaid blocks of the branch, fitted to the width | `←` `→` diagram, `s` source |
| `agents` | Subagent runs on a shared time axis | |

`Tab` and `Shift+Tab` switch views, `Esc` or `q` closes. In fullscreen mode you can also click tabs, a
file (its diff) or a diagram (its source), and use the wheel.

A flowchart that is too wide is drawn again in the other direction if no label changes. Otherwise the
viewer shows its source and the width it needs. Pi's own inline Mermaid rendering is untouched.

## Known limits

- **Changes are recorded edits, not a Git diff.** Editing a line and restoring it counts twice. `write`,
  shell and external changes are not included. Edits made by scripts inside another call are known only
  until the session is closed or reloaded, and after about 8 million characters only their counts are kept.
  At most 2,000 diff lines are shown per file.
- **Checks and agents start empty** each time a session is opened or reloaded. Checks keep the 50
  latest calls, plus any still running, and the last 64 KiB of what Pi reports for each. Your own `!` commands are not included.
- **Agents needs `pi-subagents`.** Times are when a run was reported or observed; the space between
  markers is not measured work. Runs without a known start are `untimed`.
- Diagrams cannot be clicked in the transcript itself; Pi has no hook for that.
- Outside the terminal interface only the context estimate is available, as a notification.
- There are no approval cards, memory view or build stages, because Pi has no data for them.
