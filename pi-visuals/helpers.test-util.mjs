/** Shared fakes for the tests. No Pi, no network. */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export const paint = { fg: (_color, text) => text, bold: (text) => text };
const BINDINGS = {
  "tui.select.cancel": "\x1b",
  "tui.select.up": "\x1b[A",
  "tui.select.down": "\x1b[B",
  "tui.select.pageUp": "\x1b[5~",
  "tui.select.pageDown": "\x1b[6~",
};
export const keys = { matches: (data, id) => BINDINGS[id] === data };
export const KEY = { esc: "\x1b", up: "\x1b[A", down: "\x1b[B", left: "\x1b[D", right: "\x1b[C", end: "\x1b[F", home: "\x1b[H", tab: "\t", enter: "\r" };
export const tui = (rows = 24) => ({ terminal: { rows, columns: 100 }, renders: 0, requestRender() { this.renders++; } });

let next = 0;
const entry = (message) => ({ type: "message", id: `e${++next}`, parentId: null, timestamp: "", message });
export const user = (text) => entry({ role: "user", content: text });
export const reply = (text, extra = {}) => entry({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }], ...extra });
export const call = (id, name, args) => entry({ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id, name, arguments: args }] });
export const result = (toolCallId, toolName, details, isError = false) =>
  entry({ role: "toolResult", toolCallId, toolName, content: [], details, isError });
export const patch = (added, removed) =>
  `--- f\n+++ f\n@@ -1,${removed} +1,${added} @@\n${"-old\n".repeat(removed)}${"+new\n".repeat(added)}`;

// A subagent's session file, in the shape of Pi's session format version 3.
export const childAt = (second) => Date.UTC(2026, 0, 1, 10, 0, second);
const stamped = (id, second, message) => ({ type: "message", id, parentId: null, timestamp: new Date(childAt(second)).toISOString(), message });

/** An assistant tool call and its result. */
export const editTurn = (id, path, patchText, { toolName = "edit", isError = false, at = 20 } = {}) => [
  stamped(`call-${id}`, at, { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id, name: toolName, arguments: { path } }] }),
  stamped(`result-${id}`, at, { role: "toolResult", toolCallId: id, toolName, content: [], details: { patch: patchText }, isError }),
];

export const sessionText = (cwd, entries, headerAt = 10) =>
  [{ type: "session", version: 3, id: "child", timestamp: new Date(childAt(headerAt)).toISOString(), cwd }, ...entries]
    .map((entry) => `${JSON.stringify(entry)}\n`)
    .join("");

export async function childFile(dir, name, cwd, entries) {
  const file = join(dir, `${name}.jsonl`);
  await writeFile(file, sessionText(cwd, entries));
  return file;
}
