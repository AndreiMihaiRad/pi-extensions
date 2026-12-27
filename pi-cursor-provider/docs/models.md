# Models

[README](../README.md) · [Configuration](configuration.md) · [Troubleshooting](troubleshooting.md)

How Cursor's model list becomes the list you see in Pi's `/model` picker.

## Where the list comes from

At startup the extension registers the model list from the last successful discovery, cached in
`~/.pi/agent/cursor-models-cache.json`, or the bundled catalog if there is no cache. Discovery
replaces it with your account's live catalog. An in-memory list is reused for 30 minutes. If
discovery fails after three attempts, the previous list stays registered. Catalog visibility does
not establish working access.

## Reasoning effort and variants

Cursor exposes variants for reasoning effort, thinking, and speed. The extension groups related variants under a canonical picker ID while preserving the exact advertised RPC IDs in a lookup table. Effort suffixes include `minimal`, `none`, `low`, `medium`, `high`, `xhigh`, `extra-high`, and `max`.

### Variant grouping

Each raw Cursor model ID is parsed into components:

```
{base}-{effort}[-thinking][-fast]
{base}[-thinking]-{effort}[-fast]
```

Examples:

| Raw Cursor ID                  | Base                | Effort   | Variant     |
| ------------------------------ | ------------------- | -------- | ----------- |
| `gpt-5.4-medium`               | `gpt-5.4`           | `medium` | —           |
| `gpt-5.4-high-fast`            | `gpt-5.4`           | `high`   | `-fast`     |
| `claude-4.6-opus-max-thinking` | `claude-4.6-opus`   | `max`    | `-thinking` |
| `gpt-5.1-codex-max-high`       | `gpt-5.1-codex-max` | `high`   | —           |
| `composer-2`                   | `composer-2`        | —        | —           |

Models sharing the same base, thinking mode, and speed are grouped even if only one mandatory effort tier exists. Pi's `thinkingLevelMap` selects an advertised tier; the proxy looks up its exact raw ID rather than assuming a suffix order.

| Pi Level  | Cursor Suffix                   |
| --------- | ------------------------------- |
| `off` | `none`, then the bare default; hidden if neither exists |
| `minimal` | `minimal`, then `none` or `low` |
| `low` | `low` or the nearest available fallback |
| `medium` | `medium` or the bare default |
| `high` | `high` or an available fallback |
| `xhigh` | `xhigh`, then `extra-high`, `max`, or `high` |
| `max` | `max`; hidden unless that tier is advertised |

Exact lookup preserves both historical and current suffix orders. Already raw IDs are left intact when no new effort is requested. For example, Fable's thinking variant uses `claude-fable-5-1-thinking-high`, while older Opus uses `claude-4.6-opus-high-thinking`.

```
pi selects: gpt-5.4-fast  +  effort: high    →  Cursor receives: gpt-5.4-high-fast
pi selects: gpt-5.4       +  effort: medium  →  Cursor receives: gpt-5.4-medium
pi selects: composer-2    +  (no effort)     →  Cursor receives: composer-2
```

**Collapsed** when Cursor returns either:

- **Multiple** effort suffixes for the same `(base, -fast, -thinking)` group, or
- **A single** variant whose parsed effort suffix is **non-empty** (for example only `claude-4.5-opus-high` is listed). The suffix is removed from the displayed ID so pi's reasoning-effort setting supplies it.

**Left as-is** when the group has **one** variant and the parsed effort suffix is **empty** — typically IDs with no effort segment, such as `composer-2`, `gemini-3.1-pro`, or `kimi-k2.5`.

## Raw model IDs

To see all raw Cursor model variants without dedup, start Pi with any non-empty value:

```bash
PI_CURSOR_RAW_MODELS=1 pi
```

## Context windows

These are family estimates, not measured capacity. They drive Pi's compaction thresholds. When Cursor
reports a tighter cap, the proxy scales reported usage (`round(usedTokens × piWindow / cursorWindow)`)
so compaction still fires in time.

| Family | Window |
| ------ | ------ |
| Claude without an explicit larger window in the ID | 200 k |
| Gemini 2.5 / 3.x | 1 M |
| GPT nano / mini variants | 128 k |
| GPT 5.5 | 1 M |
| GPT 5.6 Sol / Terra / Luna (Cursor's documented default, not the 1M maximum) | 272 k |
| GPT-5.x (other) | 400 k |
| Grok 4 | 256 k |
| Kimi K2.x | 262 k |
| Anything with `-1m` suffix | 1 M |
| Unknown / Composer | 200 k |

## Output limits

Discovery does not supply output limits. The registered 64,000 token output budget is an adapter
default; the proxy does not forward `max_tokens` as an enforced Cursor generation limit.

## Pricing

Costs shown in Pi are estimates, not a Cursor invoice. Recent base rates are taken from
[Cursor's pricing pages](https://cursor.com/docs/models-and-pricing), including
[Fable 5.1](https://cursor.com/docs/models/claude-fable-5-1),
[GPT 5.6 Sol](https://cursor.com/docs/models/gpt-5-6-sol) and
[Grok 4.6](https://cursor.com/docs/models/grok-4-6). Missing prices use family or generic estimates.
Account surcharges and long-context premiums are not included. The proxy scales usage for
compaction, so its token counts are not a reliable billing record.
