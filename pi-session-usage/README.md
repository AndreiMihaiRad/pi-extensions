# pi-session-usage

Shows how well the current [Pi](https://pi.dev) session uses the prompt cache, and what it has cost
so far.

## Install

From the root of a `pi-extensions` clone:

```bash
pi install "$PWD/pi-session-usage"
```

## Use

Run `/session-usage`. It prints:

```text
Cache hit rate: 81.4%
Recorded cost: $1.2345 USD
Pi's recorded estimate; not a subscription invoice.
```

- **Cache hit rate** is cache-read tokens divided by all prompt tokens (input, cache read and cache
  write). Output tokens are left out. With no prompt tokens yet, it shows `N/A`.
- **Recorded cost** is the sum of the costs Pi stored with each reply. Nothing is repriced.

Both count the whole session: every branch, history removed by compaction, and the usage of
compaction and branch summaries. That matches Pi's own `/session` totals.

## Known limits

- The cost is Pi's estimate from its model prices. On a subscription plan it is not what you pay.
- It shows nothing in print mode (`pi -p`) or other sessions without a UI.
