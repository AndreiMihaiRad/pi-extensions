import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { parseFence, renderVizFences } from "./fences.ts";
import { drawViz, MAX_BODY_BYTES, parseViz } from "./viz.ts";

const draw = (value, columns = 80) => {
  const parsed = parseViz(typeof value === "string" ? value : JSON.stringify(value));
  assert.ok(parsed.ok, parsed.error);
  return drawViz(parsed.viz, columns);
};
const rejects = (value, pattern) => {
  const parsed = parseViz(typeof value === "string" ? value : JSON.stringify(value));
  assert.equal(parsed.ok, false, `accepted ${JSON.stringify(value).slice(0, 80)}`);
  if (pattern) assert.match(parsed.error, pattern);
};
const BARS = { type: "bars", bars: [{ label: "lint", value: 1 }, { label: "tests", value: 4 }] };
const fence = (body, marker = "```") => `${marker}viz\n${typeof body === "string" ? body : JSON.stringify(body)}\n${marker}`;

test("array: boxes with indexes and pointers, then one item per row", () => {
  const value = { type: "array", values: [1, 3, 5, 8], pointers: { lo: 0, mid: 1, hi: 3 } };
  assert.deepEqual(draw(value), [
    "┌────┬─────┬───┬────┐",
    "│ 1  │  3  │ 5 │ 8  │",
    "└────┴─────┴───┴────┘",
    "  0     1    2   3",
    "  ↑     ↑        ↑",
    "  lo   mid       hi",
  ]);
  assert.deepEqual(draw(value, 14), ["[0] 1  ← lo", "[1] 3  ← mid", "[2] 5", "[3] 8  ← hi"]);
  assert.equal(draw(value, 5), undefined);
});

test("matrix: drops borders when narrow and keeps columns aligned", () => {
  const value = { type: "matrix", rows: [[1, 2], [30, 4]] };
  assert.equal(draw(value)[1], "│  1 │ 2 │");
  assert.deepEqual(draw(value, 6), [" 1  2", "30  4"]);
});

test("bars: inline, stacked when narrow, and a visible cell for small values", () => {
  assert.deepEqual(draw(BARS, 30), ["lint  ██████                 1", "tests ██████████████████████ 4"]);
  assert.deepEqual(draw(BARS, 12), ["lint 1", "███", "tests 4", "████████████"]);
  const uneven = draw({ type: "bars", bars: [{ label: "a", value: 0 }, { label: "b", value: 1 }, { label: "c", value: 9999 }] });
  assert.deepEqual(uneven.map((row) => row.split("█").length - 1), [0, 1, 40]);
  assert.ok(draw({ type: "bars", bars: [{ label: "a", value: 0 }] }));
});

test("tree: branches, or nothing when a row is too wide", () => {
  const value = { type: "tree", root: { label: "src", children: [{ label: "a", children: [{ label: "b" }] }, { label: "c" }] } };
  assert.deepEqual(draw(value), ["src", "├─ a", "│  └─ b", "└─ c"]);
  assert.equal(draw(value, 5), undefined);
});

test("memory: gaps, and null apart from no value", () => {
  const value = { type: "memory", fields: [{ offset: 8, size: 8, name: "next", value: null }, { offset: 0, size: 4, name: "len" }] };
  const rows = draw(value);
  assert.match(rows[3], /0 │ +4 │ len +│ +│/);
  assert.match(rows[4], /4 │ +4 │ \(gap\)/);
  assert.match(rows[5], /next +│ null/);
  assert.deepEqual(draw(value, 13), ["+0 (4 B)", "  len", "+4 (4 B)", "  (gap)", "+8 (8 B)", "  next = null"]);
  assert.ok(draw({ type: "memory", fields: [{ offset: 4294967295, size: 1, name: "last" }] }));
});

test("text that looks like another value keeps its quotes", () => {
  assert.deepEqual(draw({ type: "matrix", rows: [["3", "null", "", "x"]] }, 20), ['"3"  "null"  ""  x']);
});

test("invalid input is refused", () => {
  const deep = (n) => (n === 0 ? { label: "x" } : { label: "x", children: [deep(n - 1)] });
  assert.ok(draw({ type: "tree", root: deep(11) }));
  rejects({ type: "tree", root: deep(12) }, /deeper/);
  rejects({ type: "pie" }, /type must be/);
  rejects("null");
  rejects("[]");
  rejects('{"type":"array","values":["a\tb"]}', /JSON/);
  rejects({ type: "array", values: [1], extra: 1 }, /unknown/);
  rejects({ type: "array", values: [1], pointers: { a: 1 } }, /range/);
  rejects({ type: "array", values: Array(129).fill(0) }, /128/);
  rejects({ type: "array", values: ["\u001b[31m"] }, /control/);
  rejects({ type: "array", values: ["\u202eabc"] }, /control/);
  rejects('{"type":"array","values":[1e999]}', /range/);
  rejects('{"type":"array","values":[12345678901234567890]}', /range/);
  rejects({ type: "matrix", rows: [[1], [1, 2]] }, /length/);
  rejects({ type: "matrix", rows: Array(20).fill(Array(7).fill(0)) }, /cells/);
  rejects({ type: "bars", bars: [{ label: "a", value: -1 }] });
  rejects({ type: "memory", fields: [{ offset: 0, size: 0, name: "a" }] });
  rejects({ type: "memory", fields: [{ offset: 0, size: 4, name: "a" }, { offset: 3, size: 1, name: "b" }] }, /overlap/);
  rejects({ type: "memory", fields: [{ offset: 4294967295, size: 2, name: "a" }] });
  rejects(`${JSON.stringify(BARS)}${" ".repeat(MAX_BODY_BYTES)}`, /16 KiB/);
});

test("no layout exceeds its width", () => {
  const values = [
    BARS,
    { type: "array", values: ["日本語", "e\u0301", "👩‍💻", null, true], pointers: { 左: 0, r: 4 } },
    { type: "matrix", rows: [["日本", 1], ["b", -2.5]] },
    { type: "tree", root: { label: "日本", children: [{ label: "e\u0301" }] } },
    { type: "memory", fields: [{ offset: 0, size: 1, name: "日本" }, { offset: 9, size: 1, name: "z", value: "v" }] },
  ];
  for (const value of values) {
    for (let columns = -3; columns <= 120; columns++) {
      for (const row of draw(value, columns) ?? []) assert.ok(visibleWidth(row) <= columns, `${value.type} at ${columns}: ${row}`);
    }
  }
});

test("only closed, top-level viz fences are replaced", () => {
  const drawn = renderVizFences(`Before\n\n${fence(BARS)}\n\nAfter **x**\n`, 30);
  assert.match(drawn, /^Before\n\n```text\nlint  █{6} +1\ntests █{22} 4\n```\n\nAfter \*\*x\*\*\n$/);
  assert.match(renderVizFences(fence(BARS, "~~~"), 30), /^```text/);
  assert.match(renderVizFences(fence(BARS).replace("{", "{\n\t"), 30), /^```text/);
  for (const same of [
    `\`\`\`viz\n${JSON.stringify(BARS)}`,
    `\`\`\`viz\n${JSON.stringify(BARS)}\n`,
    `\`\`\`viz\n${JSON.stringify(BARS)}\n\`\`\`rust\n`,
    fence(BARS).replace("viz", "viz extra"),
    `- item\n  ${fence(BARS).replaceAll("\n", "\n  ")}`,
    fence("native bars"),
    "plain ```viz``` text",
  ]) assert.equal(renderVizFences(same, 30), same);
});

test("the size limit counts the body as written", () => {
  const padded = `   \`\`\`viz\n${"   \n".repeat(5000)}   ${JSON.stringify(BARS)}\n   \`\`\``;
  assert.equal(renderVizFences(padded, 30), padded);
  const crlf = `\`\`\`viz\r\n${"\r\n".repeat(9000)}${JSON.stringify(BARS)}\r\n\`\`\``;
  assert.equal(renderVizFences(crlf, 30), crlf);
  assert.match(renderVizFences(crlf.replace(/(\r\n){9000}/, ""), 30), /^```text/);
});

test("generated fences survive backticks in the data", () => {
  const drawn = renderVizFences(fence({ type: "tree", root: { label: "````" } }, "~~~"), 30);
  assert.equal(drawn, "`````text\n````\n`````");
});

test("parseFence removes only the fence's own indentation", () => {
  assert.equal(parseFence("  ```viz\n    a\n  ```\n\n").body, "  a");
  assert.equal(parseFence("```viz\na\n~~~"), undefined);
  assert.equal(parseFence("````viz\na\n```"), undefined);
});
