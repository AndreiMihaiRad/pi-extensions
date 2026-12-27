# Delivery sequence

[Board](KANBAN.md) · [Working agreement](README.md)

The board lists exact dependencies. These milestones describe outcomes, not a requirement to finish an entire phase before starting independent work.

| Milestone | Cards | Exit condition |
|---|---|---|
| 1. Establish evidence | TEST-01–02, RPC-01 | Known offline baseline, controllable bridge events and a dated protocol comparison or explicit evidence gap. |
| 2. Make outcomes reliable | REL-01–06 | Replacement, completion and retry scenarios are covered; retained memory is measured. |
| 3. Make schema updates reviewable | RPC-02–05, TEST-03 | Reproducible generation and wire fixtures; unresolved differences documented. |
| 4. Separate responsibilities | REF-01–07, TEST-04 | Shared lifecycle with distinct output policies, focused modules and mapped tests. |
| 5. Remove obsolete material | CLEAN-01–05, DOC-01–04 | Supported behavior, packaging and documentation agree. |
| 6. Ship as a product | PROD-01–02 | Dogfooded in this project; versioned from 0.1.0 with tagged releases. |

## First work cycle

Start TEST-01. In parallel, RPC-01 can compare repository evidence with a versioned reference if available. Then use TEST-02 to reproduce same-session replacement and abnormal completion. Keep the regression and its fix in the same change where a standalone failing test would break the baseline.

## Decision points

- No trustworthy schema source: mark RPC-02 blocked. Keep verified fallbacks and continue independent reliability work. Do not invent field meanings.
- No reproducible failure: record the evidence and narrow or close the investigation before modifying behavior.
- Keep packaged runtime files and offline registration working. Update the package file list in the same change as any runtime move. Public imports may break (maintainer decision 2026-12-14); note it in the changelog.
- Compare against TEST-01 after each change. Record existing failures separately from regressions. No large rewrite or numeric code-reduction target.
