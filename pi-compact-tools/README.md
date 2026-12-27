# pi-compact-tools

A quieter [Pi](https://pi.dev) transcript. Each built-in tool call takes one line, and its output stays
hidden until you ask for it.

## Install

From the root of a `pi-extensions` clone:

```bash
pi install "$PWD/pi-compact-tools"
```

## Use

There is nothing to configure. Press `Ctrl+O` to expand the results, and again to collapse them.

- Works for `read`, `bash`, `edit`, `write`, `grep`, `find` and `ls`.
- Errors are always shown.
- Only the display changes. The tools work as before, and the model still receives the full result.

## Known limits

- It conflicts with other extensions that replace the same built-in tools.
- Load it only once. Remove any copy in `~/.pi/agent/extensions/` before you install it.
