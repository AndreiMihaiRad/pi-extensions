---
name: viz-diagrams
description: Draw arrays with pointers, matrices, bar charts, trees or memory layouts in a reply with a `viz` code block. Use when such a picture explains data better than prose.
---

# viz blocks

Put one JSON object in a fenced block tagged `viz`, at the top level of the reply (not in a list or
quote). The terminal draws it, so write data, not hand-aligned art. Use `mermaid` for flows and
sequences.

```viz
{"type":"array","values":[1,3,5,8],"pointers":{"lo":0,"mid":1,"hi":3}}
```

Each line below is the body of a separate block:

```text
{"type":"array","values":[8,3,5],"pointers":{"pivot":2}}
{"type":"matrix","rows":[[1,2],[30,4]]}
{"type":"bars","bars":[{"label":"lint","value":1},{"label":"tests","value":4}]}
{"type":"tree","root":{"label":"src","children":[{"label":"view"}]}}
{"type":"memory","fields":[{"offset":0,"size":4,"name":"len","value":3},{"offset":8,"size":8,"name":"next","value":null}]}
```

Rules, or the block stays JSON:

- Only the fields shown. `pointers`, `children` and memory `value` are optional.
- Values are text, numbers, booleans or null. Bar values are zero or more.
- Pointers are zero-based indexes that exist. Matrix rows have equal length.
- Memory offsets and sizes are bytes; fields must not overlap. Gaps are drawn for you.
- At most 128 items, 12 tree levels and 16 KiB.

A drawing is an illustration. Do not use one as proof of test results, file changes or approvals.
