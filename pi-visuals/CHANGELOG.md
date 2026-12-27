# Changelog

## [Unreleased]

## [0.2.0] - 2026-12-27

### Added

- `/visuals changes` also shows the edits of finished subagents, one entry per child, and `context` has a
  line for the latest one. They are not added to the totals of your prompts. Opening a diff now keeps its
  entry on screen when a newer one arrives.

### Fixed

- The footer lists scrolling keys only when the content scrolls, and `←→` only when there is something to switch to.
- Agents keeps the run number when it shortens a long name.
- Agents no longer leaves a foreground workflow `running` after its call fails or is interrupted.

## [0.1.1] - 2026-12-27

### Fixed

- The Context tab wraps its note about Pi's estimate on narrow terminals instead of cutting it off.
- Empty Checks, Changes and Diagrams tabs no longer list keys that do nothing.
- Checks lists `↑ pause` while following the output and `end resume` while paused, instead of both.
- Narrow footers leave out the scroll position and the less useful keys instead of cutting off `esc close`.
- The active tab stays visible when the tab bar does not fit.

## [0.1.0] - 2026-12-27

### Added

- `viz` blocks in finished replies are drawn inline: arrays, matrices, bars, trees and memory layouts.
- `/visuals` viewer with the context estimate, Bash output, recorded edits, diagrams and subagent runs.
- `viz-diagrams` skill that teaches the model the block format.
