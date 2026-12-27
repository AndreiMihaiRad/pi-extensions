import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReadToolDefinition, initTheme } from "@earendil-works/pi-coding-agent";
import compactTools from "./index.ts";

initTheme("dark");
const theme = { fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text };

function load() {
  const tools = new Map();
  compactTools({ registerTool: (tool) => tools.set(tool.name, tool) });
  return tools;
}

const result = { content: [{ type: "text", text: "RESULT-TEXT" }], details: undefined };
const render = (tool, options, isError = false) =>
  tool
    .renderResult(result, { isPartial: false, ...options }, theme, {
      args: { path: "a.txt" },
      cwd: process.cwd(),
      isError,
      state: {},
      showImages: false,
    })
    .render(80)
    .join("\n");

test("registers the built-in tools with Pi's own metadata", () => {
  const tools = load();
  assert.deepEqual([...tools.keys()].sort(), ["bash", "edit", "find", "grep", "ls", "read", "write"]);
  const base = createReadToolDefinition(process.cwd());
  const read = tools.get("read");
  assert.equal(read.description, base.description);
  assert.deepEqual(read.parameters, base.parameters);
  assert.deepEqual(read.promptGuidelines, base.promptGuidelines);
});

test("collapsed results are empty; expanded results and errors are shown", () => {
  const read = load().get("read");
  assert.equal(render(read, { expanded: false }).trim(), "");
  assert.match(render(read, { expanded: true }), /RESULT-TEXT/);
  assert.match(render(read, { expanded: false }, true), /RESULT-TEXT/);
});

test("execute runs in the session's directory and returns the full result", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "compact-tools-"));
  try {
    writeFileSync(join(cwd, "a.txt"), "hello from cwd");
    const out = await load().get("read").execute("id", { path: "a.txt" }, undefined, undefined, { cwd });
    assert.match(out.content[0].text, /hello from cwd/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
