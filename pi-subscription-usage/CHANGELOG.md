# Changelog

## [Unreleased]

## [0.2.0] - 2026-12-28

### Added

- Monthly spend limits of company plans: Claude `spend` and OpenAI `spend_control`, shown as a bar
  row without a label, or `no limit`.

### Changed

- Usage rows are bars (`5h ━━╸────  13%`) instead of percent and reset countdown; a reached limit
  shows `limited` in place of the bar.
- The panel is up to 16 lines tall, so all four cards with their spend rows fit, and hides below
  22 terminal rows (was 20).
- Requests go only to the four known usage endpoints.
- No request starts after session shutdown. Pi's own credential lookup has no panel deadline: a
  slow one keeps the provider busy rather than being started again.
- A window with a longer label (Codex `primary` / `secondary` when the reply has no duration) gets a
  shorter bar and still shows its percent.

## [0.1.0] - 2026-12-27

### Added

- Floating panel with Claude, OpenAI Codex and OpenCode Go usage and the DeepSeek balance.
