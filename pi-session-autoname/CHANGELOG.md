# Changelog

## [Unreleased]

## [0.1.1] - 2026-12-28

### Fixed

- Gemini Pro models are no longer taken for small models when picking the title model.
- A small model writes the title only when it has the same provider and endpoint (`baseUrl`) as the
  current model; otherwise the current model writes it, so the prompt goes to no other endpoint.

## [0.1.0] - 2026-12-27

### Added

- Sessions get a name from their first prompt, then a short title from a small model of the same provider.
