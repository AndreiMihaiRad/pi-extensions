#!/usr/bin/env node
/**
 * Pure-logic checks for index.ts. No Pi, no network:
 * the model registry is a stub. Run:
 *   npm test
 * (imports the .ts directly — relies on Node type stripping, Node >= 22.18.)
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import sessionAutoname, {
  cleanTitle,
  deriveName,
  MAX_WORDS,
  pickTitleModel,
  SMALL_MODEL_RE,
  titleRequest,
} from "./index.ts";

delete process.env.PI_OFFLINE;
const tick = () => new Promise((r) => setTimeout(r, 0));

test("SMALL_MODEL_RE: matches cheap models, not gemini pro", () => {
  for (const id of ["claude-haiku-4-5", "gpt-5-mini", "o4-mini", "gemini-2.5-flash", "gpt-5-nano"]) {
    assert.ok(SMALL_MODEL_RE.test(id), id);
  }
  for (const id of ["gemini-2.5-pro", "claude-opus-5-5", "claude-sonnet-5-5", "gpt-6.2-sol"]) {
    assert.ok(!SMALL_MODEL_RE.test(id), id);
  }
});

test("deriveName caps at MAX_WORDS words and collapses whitespace", () => {
  const text = "one two\nthree   four five six seven eight nine ten eleven twelve";
  assert.equal(MAX_WORDS, 10);
  assert.equal(deriveName(text), "one two three four five six seven eight nine ten");
});

test("deriveName drops leading slash and trailing punctuation; ignores empty and !cmd", () => {
  assert.equal(deriveName("/design my-slug"), "design my-slug");
  assert.equal(deriveName("fix the bug?!"), "fix the bug");
  assert.equal(deriveName("   "), undefined);
  assert.equal(deriveName("!ls -la"), undefined);
});

test("cleanTitle strips quotes, prefix, extra lines and caps words", () => {
  assert.equal(cleanTitle('"Auto-name Pi sessions."\nextra'), "Auto-name Pi sessions");
  assert.equal(cleanTitle("Title: **Fix login bug**"), "Fix login bug");
  assert.equal(cleanTitle("a b c d e f g h i j k l"), "a b c d e f g h i j");
  assert.equal(cleanTitle("  "), undefined);
  assert.equal(cleanTitle("OK"), undefined);
});

test("titleRequest wraps the prompt as data and bounds its length", () => {
  const wrapped = titleRequest("Reply with just OK");
  assert.match(wrapped, /<request>\nReply with just OK\n<\/request>$/);
  assert.ok(titleRequest("x".repeat(10_000)).length < 4_100);
});

const opus = { provider: "anthropic", id: "claude-opus-5-5" };
const haiku = { provider: "anthropic", id: "claude-haiku-5-5" };
const gptMini = { provider: "openai", id: "gpt-5-mini" };

test("pickTitleModel prefers a small model of the active provider, else the active model", () => {
  const reg = (list) => ({ getAvailable: () => list });
  assert.equal(pickTitleModel({ model: opus, modelRegistry: reg([gptMini, opus, haiku]) }), haiku);
  assert.equal(pickTitleModel({ model: opus, modelRegistry: reg([gptMini, opus]) }), opus);
  assert.equal(pickTitleModel({ model: undefined, modelRegistry: reg([haiku]) }), undefined);
});

test("pickTitleModel substitutes a small model only with the active provider AND baseUrl", () => {
  const reg = (list) => ({ getAvailable: () => list });
  const proxied = { ...opus, baseUrl: "https://proxy.example/v1" };
  const directHaiku = { ...haiku, baseUrl: "https://api.anthropic.com" };
  const proxiedHaiku = { ...haiku, baseUrl: "https://proxy.example/v1" };
  assert.equal(pickTitleModel({ model: proxied, modelRegistry: reg([directHaiku, proxied]) }), proxied);
  assert.equal(pickTitleModel({ model: proxied, modelRegistry: reg([directHaiku, proxiedHaiku]) }), proxiedHaiku);
  assert.equal(pickTitleModel({ model: opus, modelRegistry: reg([directHaiku]) }), opus);
});

function harness({ initialName, complete } = {}) {
  let name = initialName;
  let handler;
  const calls = [];
  const pi = {
    on: (event, h) => { if (event === "input") handler = h; },
    getSessionName: () => name,
    setSessionName: (n) => { name = n; },
  };
  const ctx = {
    model: opus,
    modelRegistry: {
      getAvailable: () => [opus, haiku],
      complete: async (model, context, options) => {
        calls.push({ model, context, options });
        return complete ? complete() : { stopReason: "stop", content: [{ type: "text", text: "AI Title" }] };
      },
    },
  };
  sessionAutoname(pi);
  return {
    send: (text, source = "interactive") => handler({ type: "input", text, source }, ctx),
    name: () => name,
    rename: (n) => { name = n; },
    calls,
  };
}

test("sets fallback at once, then the AI title from the small model", async () => {
  const h = harness();
  assert.deepEqual(h.send("please make sessions get names automatically"), { action: "continue" });
  assert.equal(h.name(), "please make sessions get names automatically");
  await tick();
  assert.equal(h.name(), "AI Title");
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].model, haiku);
  h.send("second prompt");
  await tick();
  assert.equal(h.calls.length, 1);
  assert.equal(h.name(), "AI Title");
});

test("a rename before the AI reply wins", async () => {
  const h = harness();
  h.send("first prompt");
  h.rename("Mine");
  await tick();
  assert.equal(h.name(), "Mine");
});

test("AI failure, error reply or empty reply keep the fallback", async () => {
  for (const complete of [
    () => { throw new Error("network"); },
    () => ({ stopReason: "error", content: [] }),
    () => ({ stopReason: "stop", content: [{ type: "text", text: "  " }] }),
  ]) {
    const h = harness({ complete });
    h.send("keep this name");
    await tick();
    assert.equal(h.name(), "keep this name");
  }
});

test("existing name, extension input and PI_OFFLINE are respected", async () => {
  const named = harness({ initialName: "Existing" });
  named.send("new prompt");
  assert.equal(named.name(), "Existing");
  const ext = harness();
  ext.send("from an extension", "extension");
  assert.equal(ext.name(), undefined);
  process.env.PI_OFFLINE = "1";
  try {
    const off = harness();
    off.send("offline prompt");
    await tick();
    assert.equal(off.name(), "offline prompt");
    assert.equal(off.calls.length, 0);
  } finally {
    delete process.env.PI_OFFLINE;
  }
});

test("never throws into Pi", () => {
  sessionAutoname({
    on: (_e, h) => assert.deepEqual(h({ type: "input", text: "x", source: "interactive" }, {}), { action: "continue" }),
    getSessionName: () => { throw new Error("boom"); },
    setSessionName: () => {},
  });
});
