# pi-compact-tools

Shows one line per built-in tool call. The result stays hidden until you expand it.

## Install

```bash
pi install /path/to/pi-extensions/pi-compact-tools
```

## Behavior

- Applies to `read`, `bash`, `edit`, `write`, `grep`, `find` and `ls`.
- A collapsed row shows only the call line. Expand it with `Ctrl+O` to see Pi's normal output.
- Errors are always shown.
- Only the display changes. Descriptions, parameters and execution are Pi's own, and the model still
  receives the full result.

## Known limits

- It re-registers the built-in tools, so it conflicts with other extensions that replace the same ones.
- It must be loaded once. Remove any copy in `~/.pi/agent/extensions/` before installing the package.
