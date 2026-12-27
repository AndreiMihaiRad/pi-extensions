# Showing things with pi-visuals

Root sessions load `pi-visuals`. It draws `viz` blocks in your replies and gives the user `/visuals`.

## Diagrams in replies

Draw when the shape of the data is the point and prose would make the reader rebuild it. One diagram
is usually enough; skip it for short answers, plain lists and anything a sentence covers.

| To show | Use |
| --- | --- |
| Event order, lifecycles, control flow | `mermaid` |
| Package, module or call hierarchy | `viz` `tree` |
| Sizes, counts or timings compared | `viz` `bars` |
| Indexes, cursors, buffers, grids, byte layouts | `viz` `array`, `matrix`, `memory` |

- Read the `viz-diagrams` skill before the first `viz` block in a session: an invalid block stays JSON.
- Say the conclusion in text too. A diagram illustrates a result; it is not evidence for it.
- Use only values you have seen in files or output, never estimates drawn as data.
- Blocks are drawn only in your own replies. In files, commit messages, subagent tasks and terminal
  mockups, use plain text. Subagent replies are not drawn either: draw their findings yourself if it helps.

## Pointing to `/visuals`

Only the user can open it, so never claim to have looked at it. Instead of pasting long output, you can
name the view that has it:

- `/visuals checks`: output of your own Bash calls since the session was opened.
- `/visuals changes`: your own `edit` calls per prompt, and those of each finished subagent as a separate
  entry. It is not a Git diff and leaves out `write` and shell changes, so also new files.
- `/visuals agents`: status and times of subagent runs, not their output.
- `/visuals diagrams`: every diagram in your replies, with its source.

`checks` does not include what subagents ran, and subagent entries in `changes` are gone after a reload.
For the complete result of a `builder` run, point to `git diff`. Always state check results and changed
files in the reply itself.
