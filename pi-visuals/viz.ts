/**
 * `viz` blocks: one JSON object describing an array, matrix, bar chart, tree or memory layout,
 * drawn as Unicode text. Anything invalid or too wide returns undefined and stays source.
 */
import { visibleWidth } from "@earendil-works/pi-tui";

export const MAX_BODY_BYTES = 16 * 1024;
export const MAX_ITEMS = 128;
export const MAX_DEPTH = 12;
export const MAX_BAR_CELLS = 40;
const MAX_MEMORY_END = 4 * 1024 ** 3;
/** Below this many cells a bar next to its label says little, so it moves under the label. */
const MIN_INLINE_BAR = 8;

type Scalar = string | number | boolean | null;
interface TreeNode {
  label: string;
  children: TreeNode[];
}
interface MemoryField {
  offset: number;
  size: number;
  name: string;
  /** Absent when the source gave no value; `null` is a value. */
  value?: Scalar;
}
export type Viz =
  | { type: "array"; values: Scalar[]; pointers: [name: string, index: number][] }
  | { type: "matrix"; rows: Scalar[][] }
  | { type: "bars"; bars: { label: string; value: number }[] }
  | { type: "tree"; root: TreeNode }
  | { type: "memory"; fields: MemoryField[] };

class Invalid extends Error {}

function fail(message: string): never {
  throw new Invalid(message);
}

// --- Validation -----------------------------------------------------------

function object(value: unknown, what: string, required: string[], optional: string[] = []): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`${what} must be an object`);
  const keys = Object.keys(value);
  for (const key of required) if (!keys.includes(key)) fail(`${what} needs "${key}"`);
  for (const key of keys) {
    if (!required.includes(key) && !optional.includes(key)) fail(`${what} has an unknown field`);
  }
  return value as Record<string, unknown>;
}

function list(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value) || value.length === 0) fail(`${what} must be a non-empty array`);
  if (value.length > MAX_ITEMS) fail(`${what} has more than ${MAX_ITEMS} items`);
  return value;
}

/** Controls, bidi overrides and lone surrogates could disturb the terminal; joiners are needed by scripts and emoji. */
function safeText(value: string): string {
  if (/[\p{Cc}\p{Cs}\u2028\u2029]|(?![\u200c\u200d])\p{Cf}/u.test(value)) fail("text has control characters");
  return value;
}

function label(value: unknown, what: string): string {
  if (typeof value !== "string" || value.trim() === "") fail(`${what} must be non-empty text`);
  return safeText(value);
}

function finite(value: number): number {
  // JSON.parse rounds large integers and overflows to Infinity; showing those would misreport the source.
  if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) fail("number out of range");
  return value;
}

function scalar(value: unknown): Scalar {
  if (typeof value === "string") return safeText(value);
  if (typeof value === "number") return finite(value);
  if (typeof value === "boolean" || value === null) return value;
  fail("values must be text, numbers, booleans or null");
}

function integer(value: unknown, what: string, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) fail(`${what} is out of range`);
  return value as number;
}

function parseTree(value: unknown, depth: number, count: { nodes: number }): TreeNode {
  if (depth > MAX_DEPTH) fail(`tree is deeper than ${MAX_DEPTH} levels`);
  if (++count.nodes > MAX_ITEMS) fail(`tree has more than ${MAX_ITEMS} nodes`);
  const node = object(value, "tree node", ["label"], ["children"]);
  const children = node.children === undefined ? [] : node.children;
  if (!Array.isArray(children)) fail("children must be an array");
  return { label: label(node.label, "label"), children: children.map((child) => parseTree(child, depth + 1, count)) };
}

function parseMemory(value: unknown): MemoryField[] {
  const fields = list(value, "fields").map((item) => {
    const raw = object(item, "field", ["offset", "size", "name"], ["value"]);
    const offset = integer(raw.offset, "offset", 0, MAX_MEMORY_END);
    const field: MemoryField = {
      offset,
      size: integer(raw.size, "size", 1, MAX_MEMORY_END - offset),
      name: label(raw.name, "name"),
    };
    if ("value" in raw) field.value = scalar(raw.value);
    return field;
  });
  fields.sort((a, b) => a.offset - b.offset);
  fields.forEach((field, i) => {
    const previous = fields[i - 1];
    if (previous && previous.offset + previous.size > field.offset) fail("fields overlap");
  });
  return fields;
}

function validate(data: unknown): Viz {
  const type = (data as { type?: unknown } | null)?.type;
  switch (type) {
    case "array": {
      const raw = object(data, "array", ["type", "values"], ["pointers"]);
      const values = list(raw.values, "values").map(scalar);
      const pointers = raw.pointers === undefined ? {} : raw.pointers;
      if (typeof pointers !== "object" || pointers === null || Array.isArray(pointers)) fail("pointers must be an object");
      const entries = Object.entries(pointers);
      if (entries.length > MAX_ITEMS) fail(`more than ${MAX_ITEMS} pointers`);
      return {
        type,
        values,
        pointers: entries.map(([name, index]) => [
          label(name, "pointer name"),
          integer(index, "pointer", 0, values.length - 1),
        ]),
      };
    }
    case "matrix": {
      const raw = object(data, "matrix", ["type", "rows"]);
      const rows = list(raw.rows, "rows").map((row) => list(row, "row").map(scalar));
      const columns = rows[0]!.length;
      if (rows.some((row) => row.length !== columns)) fail("rows differ in length");
      if (rows.length * columns > MAX_ITEMS) fail(`more than ${MAX_ITEMS} cells`);
      return { type, rows };
    }
    case "bars": {
      const raw = object(data, "bars", ["type", "bars"]);
      const bars = list(raw.bars, "bars").map((item) => {
        const bar = object(item, "bar", ["label", "value"]);
        if (typeof bar.value !== "number" || bar.value < 0) fail("bar values must be zero or more");
        return { label: label(bar.label, "label"), value: finite(bar.value) };
      });
      return { type, bars };
    }
    case "tree": {
      const raw = object(data, "tree", ["type", "root"]);
      return { type, root: parseTree(raw.root, 1, { nodes: 0 }) };
    }
    case "memory": {
      const raw = object(data, "memory", ["type", "fields"]);
      return { type, fields: parseMemory(raw.fields) };
    }
    default:
      return fail('type must be "array", "matrix", "bars", "tree" or "memory"');
  }
}

export type ParsedViz = { ok: true; viz: Viz } | { ok: false; error: string };

/** `bytes` is the size as written, when that differs from `body`. */
export function parseViz(body: string, bytes = Buffer.byteLength(body, "utf8")): ParsedViz {
  if (bytes > MAX_BODY_BYTES) return { ok: false, error: "larger than 16 KiB" };
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return { ok: false, error: "not valid JSON" };
  }
  try {
    return { ok: true, viz: validate(data) };
  } catch (error) {
    if (error instanceof Invalid) return { ok: false, error: error.message };
    throw error;
  }
}

// --- Layout ---------------------------------------------------------------

const widest = (texts: readonly string[]): number => texts.reduce((max, text) => Math.max(max, visibleWidth(text)), 0);
const padEnd = (text: string, width: number): string => text + " ".repeat(Math.max(0, width - visibleWidth(text)));
const padStart = (text: string, width: number): string => " ".repeat(Math.max(0, width - visibleWidth(text))) + text;

function center(text: string, width: number): string {
  const space = Math.max(0, width - visibleWidth(text));
  const left = Math.floor(space / 2);
  return " ".repeat(left) + text + " ".repeat(space - left);
}

/** Text that would read as another kind of value, such as "3" or "null", keeps its quotes. */
function show(value: Scalar): string {
  if (typeof value !== "string") return String(value);
  if (value.trim() !== value || value === "" || /^(null|true|false|-?\d[\d.eE+-]*)$/.test(value)) return JSON.stringify(value);
  return value;
}

function rule(widths: readonly number[], [left, middle, right]: readonly [string, string, string]): string {
  return left + widths.map((width) => "─".repeat(width)).join(middle) + right;
}

const TOP = ["┌", "┬", "┐"] as const;
const MIDDLE = ["├", "┼", "┤"] as const;
const BOTTOM = ["└", "┴", "┘"] as const;
const boxed = (cells: readonly string[]): string => `│${cells.join("│")}│`;

/** The first layout whose rows all fit. */
function firstFit(columns: number, layouts: (() => string[] | undefined)[]): string[] | undefined {
  for (const layout of layouts) {
    const rows = layout()?.map((row) => row.trimEnd());
    if (rows && widest(rows) <= columns) return rows;
  }
  return undefined;
}

function drawArray(values: Scalar[], pointers: [string, number][], columns: number): string[] | undefined {
  const cells = values.map(show);
  const names = cells.map((_, i) => pointers.filter(([, index]) => index === i).map(([name]) => name));
  return firstFit(columns, [
    () => {
      const widths = cells.map((cell, i) => widest([cell, String(i), ...names[i]!]) + 2);
      const under = (texts: string[]) => ` ${texts.map((text, i) => center(text, widths[i]!)).join(" ")}`;
      const rows = [
        rule(widths, TOP),
        boxed(cells.map((cell, i) => center(cell, widths[i]!))),
        rule(widths, BOTTOM),
        under(cells.map((_, i) => String(i))),
      ];
      const depth = Math.max(...names.map((at) => at.length));
      if (depth > 0) rows.push(under(names.map((at) => (at.length > 0 ? "↑" : ""))));
      for (let line = 0; line < depth; line++) rows.push(under(names.map((at) => at[line] ?? "")));
      return rows;
    },
    () => {
      const indexWidth = String(cells.length - 1).length;
      const cellWidth = widest(cells);
      return cells.map((cell, i) => {
        const at = names[i]!.length > 0 ? `  ← ${names[i]!.join(", ")}` : "";
        return `[${String(i).padStart(indexWidth)}] ${padEnd(cell, cellWidth)}${at}`;
      });
    },
  ]);
}

function drawMatrix(rows: Scalar[][], columns: number): string[] | undefined {
  const text = rows.map((row) => row.map(show));
  const widths = text[0]!.map((_, c) => widest(text.map((row) => row[c]!)));
  const align = (r: number) =>
    text[r]!.map((cell, c) => (typeof rows[r]![c] === "number" ? padStart(cell, widths[c]!) : padEnd(cell, widths[c]!)));
  return firstFit(columns, [
    () => {
      const outer = widths.map((width) => width + 2);
      const body = text.map((_, r) => boxed(align(r).map((cell) => ` ${cell} `)));
      return [rule(outer, TOP), ...body.flatMap((row, i) => (i > 0 ? [rule(outer, MIDDLE), row] : [row])), rule(outer, BOTTOM)];
    },
    () => text.map((_, r) => align(r).join("  ")),
    () => text.map((_, r) => align(r).join(" ")),
  ]);
}

/** Any nonzero value gets at least one cell. */
export function barCells(value: number, max: number, room: number): number {
  return value <= 0 || max <= 0 ? 0 : Math.max(1, Math.round(room * (value / max)));
}

function drawBars(bars: { label: string; value: number }[], columns: number): string[] | undefined {
  const labels = widest(bars.map((bar) => bar.label));
  const values = widest(bars.map((bar) => String(bar.value)));
  const max = Math.max(...bars.map((bar) => bar.value));
  return firstFit(columns, [
    () => {
      const room = Math.min(MAX_BAR_CELLS, columns - labels - values - 2);
      if (room < MIN_INLINE_BAR) return undefined;
      return bars.map((bar) => `${padEnd(bar.label, labels)} ${"█".repeat(barCells(bar.value, max, room)).padEnd(room)} ${bar.value}`);
    },
    () => {
      const room = Math.min(MAX_BAR_CELLS, columns);
      if (room < 1) return undefined;
      return bars.flatMap((bar) => {
        const cells = barCells(bar.value, max, room);
        return [`${bar.label} ${bar.value}`, ...(cells > 0 ? ["█".repeat(cells)] : [])];
      });
    },
  ]);
}

function drawTree(root: TreeNode, columns: number): string[] | undefined {
  const rows = [root.label];
  const visit = (nodes: TreeNode[], prefix: string): void => {
    nodes.forEach((node, i) => {
      const last = i === nodes.length - 1;
      rows.push(`${prefix}${last ? "└─ " : "├─ "}${node.label}`);
      visit(node.children, prefix + (last ? "   " : "│  "));
    });
  };
  visit(root.children, "");
  return firstFit(columns, [() => rows]);
}

function drawMemory(fields: MemoryField[], columns: number): string[] | undefined {
  const rows: { offset: number; size: number; name: string; value: string }[] = [];
  let end: number | undefined;
  for (const field of fields) {
    if (end !== undefined && field.offset > end) rows.push({ offset: end, size: field.offset - end, name: "(gap)", value: "" });
    rows.push({ ...field, value: field.value === undefined ? "" : show(field.value) });
    end = field.offset + field.size;
  }
  return firstFit(columns, [
    () => {
      const table = [["offset", "size", "name", "value"], ...rows.map((r) => [String(r.offset), String(r.size), r.name, r.value])];
      const widths = [0, 1, 2, 3].map((c) => widest(table.map((row) => row[c]!)));
      const outer = widths.map((width) => width + 2);
      const line = (row: string[]) =>
        boxed(row.map((cell, c) => ` ${c < 2 ? padStart(cell, widths[c]!) : padEnd(cell, widths[c]!)} `));
      return [rule(outer, TOP), line(table[0]!), rule(outer, MIDDLE), ...table.slice(1).map(line), rule(outer, BOTTOM)];
    },
    () => rows.flatMap((r) => [`+${r.offset} (${r.size} B)`, `  ${r.name}${r.value === "" ? "" : ` = ${r.value}`}`]),
  ]);
}

/** Rows no wider than `columns`, or undefined when no layout fits. */
export function drawViz(viz: Viz, columns: number): string[] | undefined {
  switch (viz.type) {
    case "array":
      return drawArray(viz.values, viz.pointers, columns);
    case "matrix":
      return drawMatrix(viz.rows, columns);
    case "bars":
      return drawBars(viz.bars, columns);
    case "tree":
      return drawTree(viz.root, columns);
    case "memory":
      return drawMemory(viz.fields, columns);
  }
}
