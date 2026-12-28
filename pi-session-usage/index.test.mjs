import assert from "node:assert/strict";
import { test } from "node:test";
import sessionUsageExtension, { formatSessionUsage, summarizeSessionUsage } from "./index.ts";

function usage(input = 0, cacheRead = 0, cacheWrite = 0, cost = 0, output = 0) {
  return {
    input, cacheRead, cacheWrite, output,
    totalTokens: input + cacheRead + cacheWrite + output,
    cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
  };
}

let nextId = 0;
function entry(fields) {
  return { id: String(++nextId), parentId: null, timestamp: "2026-11-26T00:00:00.000Z", ...fields };
}

function assistant(recordedUsage, fields = {}) {
  return entry({ type: "message", message: {
    role: "assistant", content: [], api: "anthropic-messages", provider: "anthropic",
    model: "test-model", timestamp: 0, stopReason: "stop", usage: recordedUsage, ...fields,
  } });
}

function toolResult(recordedUsage) {
  return entry({ type: "message", message: {
    role: "toolResult", toolCallId: "call-1", toolName: "test", content: [],
    isError: false, timestamp: 0, ...(recordedUsage ? { usage: recordedUsage } : {}),
  } });
}

const auxiliaryEntries = {
  usage: (u) => entry({ type: "usage", kind: "future-operation", provider: "test", model: "test", usage: u }),
  compaction: (u) => entry({ type: "compaction", summary: "earlier history", firstKeptEntryId: "1", tokensBefore: 500, usage: u }),
  branch_summary: (u) => entry({ type: "branch_summary", summary: "left branch", fromId: "1", usage: u }),
};

for (const [source, makeEntry] of Object.entries({ assistant, toolResult, ...auxiliaryEntries })) {
  test(`counts ${source} usage once`, () => {
    assert.deepEqual(summarizeSessionUsage([makeEntry(usage(10, 70, 20, 0.125, 999))]), {
      promptTokens: 100, cacheRead: 70, cost: 0.125,
    });
  });
}

test("weights by prompt tokens, includes cache writes, excludes output and token subsets", () => {
  const first = usage(10, 90, 0, 0.25, 10_000);
  const second = { ...usage(700, 100, 100, 0.5, 20_000), cacheWrite1h: 100, reasoning: 5_000 };
  const totals = summarizeSessionUsage([assistant(first), assistant(second)]);
  assert.deepEqual(totals, { promptTokens: 1000, cacheRead: 190, cost: 0.75 });
  assert.equal(formatSessionUsage(totals),
    "Cache hit rate: 19.0%\nRecorded cost: $0.7500 USD\nPi's recorded estimate; not a subscription invoice.");
});

test("includes compacted and alternate-branch history across model switches", () => {
  const oldBranch = assistant(usage(10, 90, 0, 0.1));
  const currentBranch = assistant(usage(20, 80, 0, 0.2), { provider: "openai", model: "other-model" });
  const entries = [
    oldBranch,
    entry({ type: "model_change", provider: "openai", modelId: "other-model" }),
    auxiliaryEntries.compaction(usage(30, 70, 0, 0.3)),
    currentBranch,
    auxiliaryEntries.branch_summary(usage(40, 60, 0, 0.4)),
    auxiliaryEntries.usage(usage(50, 50, 0, 0.5)),
    toolResult(usage(60, 40, 0, 0.6)),
    entry({ type: "context_edit", targetId: oldBranch.id, replacement: null }),
  ];
  const totals = summarizeSessionUsage(entries);
  assert.equal(totals.promptTokens, 600);
  assert.equal(totals.cacheRead, 390);
  assert.ok(Math.abs(totals.cost - 2.1) < 1e-12);
  assert.match(formatSessionUsage(totals), /Cache hit rate: 65\.0%\nRecorded cost: \$2\.1000 USD/);
});

test("ignores optional missing usage and non-accounting entries", () => {
  const entries = [
    toolResult(),
    entry({ type: "compaction", summary: "manual", firstKeptEntryId: "1", tokensBefore: 100 }),
    entry({ type: "branch_summary", summary: "manual", fromId: "1" }),
    entry({ type: "message", message: { role: "user", content: "hello", timestamp: 0 } }),
    entry({ type: "message", message: { role: "system", content: "system", timestamp: 0 } }),
    entry({ type: "custom", customType: "ignored", data: { usage: usage(999, 999, 999, 999) } }),
  ];
  assert.deepEqual(summarizeSessionUsage(entries), { promptTokens: 0, cacheRead: 0, cost: 0 });
});

test("uses recorded total cost, not component prices or the current model", () => {
  const u = usage(25, 75, 0, 0.001234);
  u.cost.input = 999;
  assert.match(formatSessionUsage(summarizeSessionUsage([assistant(u)])), /Recorded cost: \$0\.0012 USD/);
});

test("empty or output-only sessions show N/A without hiding recorded cost", () => {
  assert.equal(formatSessionUsage(summarizeSessionUsage([])),
    "Cache hit rate: N/A\nRecorded cost: $0.0000 USD\nPi's recorded estimate; not a subscription invoice.");
  assert.match(formatSessionUsage(summarizeSessionUsage([assistant(usage(0, 0, 0, 0.125, 500))])),
    /Cache hit rate: N\/A\nRecorded cost: \$0\.1250 USD/);
});

test("nonempty uncached, cache-write-only and fully cached sessions", () => {
  for (const [u, expected] of [[usage(100), "0.0%"], [usage(0, 0, 100), "0.0%"], [usage(0, 100), "100.0%"]]) {
    assert.ok(formatSessionUsage(summarizeSessionUsage([assistant(u)])).startsWith(`Cache hit rate: ${expected}\n`));
  }
});

function freezeDeep(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeDeep(child);
    Object.freeze(value);
  }
  return value;
}

function onlyAllowed(properties) {
  return new Proxy(properties, {
    get(target, key) {
      assert.ok(Object.hasOwn(target, key), `Unexpected API access: ${String(key)}`);
      return target[key];
    },
    set() { assert.fail("Unexpected API mutation"); },
  });
}

test("registers one display-only command, reads fresh session data and never mutates entries", async (t) => {
  t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected network request"));
  let command;
  sessionUsageExtension(onlyAllowed({ registerCommand(name, definition) {
    assert.equal(name, "session-usage");
    assert.equal(command, undefined);
    assert.ok(definition.description);
    command = definition;
  } }));
  let entries = freezeDeep([assistant(usage(20, 80, 0, 0.125))]);
  const notifications = [];
  const ctx = onlyAllowed({
    hasUI: true,
    sessionManager: onlyAllowed({ getEntries: () => entries }),
    ui: onlyAllowed({ notify: (text, level) => notifications.push({ text, level }) }),
  });
  const before = structuredClone(entries);
  await command.handler("", ctx);
  await command.handler("", ctx);
  assert.deepEqual(entries, before);
  assert.equal(notifications.length, 2);
  assert.deepEqual(notifications[0], notifications[1]);
  assert.equal(notifications[0].level, "info");
  assert.match(notifications[0].text, /Cache hit rate: 80\.0%\nRecorded cost: \$0\.1250 USD/);
  entries = freezeDeep([assistant(usage(50, 50, 0, 0.5))]);
  await command.handler("", ctx);
  assert.match(notifications[2].text, /Cache hit rate: 50\.0%\nRecorded cost: \$0\.5000 USD/);
});

test("does not attempt UI output in a headless context", async () => {
  let command;
  sessionUsageExtension({ registerCommand: (_name, definition) => { command = definition; } });
  await command.handler("", onlyAllowed({ hasUI: false }));
});
