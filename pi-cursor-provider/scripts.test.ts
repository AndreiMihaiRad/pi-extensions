import { afterEach, describe, expect, test } from "vitest";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const roots: string[] = [];
function fixture(models: unknown[]) {
  const root = mkdtempSync(join(tmpdir(), "cursor-refresh-test-"));
  roots.push(root);
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, ".pi", "agent"), { recursive: true });
  const script = join(root, "scripts", "refresh-models.mjs");
  copyFileSync(new URL("./scripts/refresh-models.mjs", import.meta.url), script);
  writeFileSync(join(root, ".pi", "agent", "cursor-models-cache.json"), JSON.stringify({ models }));
  const snapshot = join(root, "cursor-models-raw.json");
  writeFileSync(snapshot, "original snapshot\n");
  const run = () => spawnSync(process.execPath, [script], {
    env: { ...process.env, HOME: root }, encoding: "utf8", timeout: 5_000,
  });
  return { run, snapshot };
}
afterEach(() => {
  for (const root of roots.splice(0)) {
    for (const path of ["scripts/refresh-models.mjs", ".pi/agent/cursor-models-cache.json", "cursor-models-raw.json"]) {
      const file = join(root, path);
      if (existsSync(file)) unlinkSync(file);
    }
    for (const path of ["scripts", ".pi/agent", ".pi"]) rmdirSync(join(root, path));
    rmdirSync(root);
  }
});

describe("model snapshot refresh", () => {
  test("publishes only normalized fields and preserves privacy labels", () => {
    const model = {
      id: "claude-fable-5-1-high", name: "Claude Fable 5.1 (NO ZDR)",
      reasoning: true, contextWindow: 200_000, maxTokens: 64_000,
      credentials: { accessToken: "test" },
    };
    const { run, snapshot } = fixture([model]);
    expect(run().status).toBe(0);
    const text = readFileSync(snapshot, "utf8");
    expect(JSON.parse(text)).toEqual([{
      id: model.id, name: model.name, reasoning: true, contextWindow: 200_000, maxTokens: 64_000,
    }]);
    expect(text).not.toContain('"credentials"');
    expect(text).not.toContain('"accessToken"');
  });

  test.each([null, {}, { id: "bad", name: "Bad", reasoning: false, contextWindow: -1, maxTokens: 1 }])(
    "invalid cache does not overwrite the snapshot: %j", (model) => {
      const { run, snapshot } = fixture([model]);
      expect(run().status).not.toBe(0);
      expect(readFileSync(snapshot, "utf8")).toBe("original snapshot\n");
    },
  );
});

const timelineScript = fileURLToPath(new URL("./scripts/debug-log-timeline.mjs", import.meta.url));
const timelineFiles: string[] = [];
function runTimeline(lines: unknown[], ...args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "cursor-timeline-test-"));
  const file = join(dir, "pi-cursor-provider-debug-synthetic.log");
  timelineFiles.push(file);
  writeFileSync(file, lines.map((line) => typeof line === "string" ? line : JSON.stringify(line)).join("\n") + "\n");
  return spawnSync(process.execPath, [timelineScript, ...args, file], { encoding: "utf8", timeout: 5_000 });
}
afterEach(() => {
  for (const file of timelineFiles.splice(0)) {
    unlinkSync(file);
    rmdirSync(join(file, ".."));
  }
});

const ts = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
const currentLog = [
  { ts: ts(0), event: "proxy.start", port: 4321 },
  { ts: ts(1), event: "http.chat.body", requestId: "req-1", body: { model: "composer-2", stream: true, pi_session_id: "s1", messages: [{}, {}] } },
  { ts: ts(1), event: "chat.no_checkpoint", requestId: "req-1", convKey: "c1", conversationId: "conv-1" },
  { ts: ts(2), event: "stream.retryable_connect_error", requestId: "req-1", message: "synthetic unavailable", attempt: 1 },
  { ts: ts(3), event: "stream.retry", requestId: "req-1", attempt: 1, maxRetries: 2, connectError: true },
  { ts: ts(4), event: "stream.retry", requestId: "req-1", attempt: 2, maxRetries: 2, connectError: false },
  { ts: ts(5), event: "stream.stall_timeout", requestId: "req-1", modelId: "composer-2" },
  { ts: ts(6), event: "stream.bridge_close", requestId: "req-1", code: 1, cancelled: false, mcpExecReceived: false, retryCount: 2 },
  { ts: ts(6), event: "stream.checkpoint_committed", requestId: "req-1", stored: {
    conversationId: "conv-1", checkpoint: { __type: "Uint8Array", byteLength: 12, sha256: "x" },
    blobStore: { __type: "Map", size: 3, entries: [] }, lastTotalTokens: 500, effectiveContextWindow: 100000,
  } },
  { ts: ts(7), event: "http.chat.error", requestId: "req-2", status: 400 },
  { ts: ts(8), event: "nonstream.exec_rejected", requestId: "req-3", exec: { toolName: "read", toolCallId: "call-1" } },
  { ts: ts(9), event: "exec.unhandled", execCase: "futureExec" },
  { ts: ts(9), event: "exec.unknownReplied", requestField: 99, resultField: 100 },
  { ts: ts(9), event: "bridge.cleanup_failed", operation: "kill" },
];

describe("debug log timeline", () => {
  test("shows current retry, stall, error and checkpoint events in text output", () => {
    const result = runTimeline(currentLog);
    expect(result.status).toBe(0);
    const out = result.stdout;
    expect(out).toContain("retries=[1/2 connect, 2/2]");
    expect(out).toContain("connectErrors=1");
    expect(out).toContain("STALL_TIMEOUT");
    expect(out).toContain("NO_CHECKPOINT");
    expect(out).toContain("retryCount=2");
    expect(out).toContain("checkpointCommitted(bytes=12, blobs=3, tokens=500)");
    expect(out).toContain("status=400");
    expect(out).not.toContain("unknown error");
    expect(out).toContain("execRejected=[read:call-1]");
    expect(out).toMatch(/exec\.unhandled\s+execCase=futureExec/);
    expect(out).toMatch(/exec\.unknownReplied\s+requestField=99 resultField=100/);
    expect(out).toMatch(/bridge\.cleanup_failed\s+operation=kill/);
    for (const name of ["stream.retry", "stream.stall_timeout", "stream.retryable_connect_error", "nonstream.exec_rejected"]) {
      expect(out).toMatch(new RegExp(`\\d+\\s+${name.replace(/\./g, "\\.")}\\n`));
    }
    expect(out).not.toContain("Legacy events");
  });

  test("JSON summary exposes the same current fields", () => {
    const result = runTimeline(currentLog, "--json");
    expect(result.status).toBe(0);
    const summary = JSON.parse(result.stdout);
    const [req1, req2, req3] = summary.requests;
    expect(req1).toMatchObject({
      retries: [{ attempt: 1, maxRetries: 2, connectError: true }, { attempt: 2, maxRetries: 2, connectError: false }],
      connectErrors: 1, stallTimeout: true, noCheckpoint: true,
      bridgeClose: { code: 1, cancelled: false, retryCount: 2 },
      checkpointCommitted: { conversationId: "conv-1", checkpointBytes: 12, blobCount: 3, lastTotalTokens: 500 },
    });
    expect(req2).toMatchObject({ errorStatus: 400 });
    expect(req2.error).toBeUndefined();
    expect(req3.execRejected).toEqual(["read:call-1"]);
    expect(summary.notableCounts).toMatchObject({ "stream.retry": 2, "stream.stall_timeout": 1 });
    expect(summary.legacyCounts).toEqual({});
  });

  test("unknown events and malformed lines do not break output", () => {
    const lines = [
      { ts: ts(0), event: "future.event", requestId: "req-9", payload: { nested: true } },
      { ts: ts(1) },
      "null",
      "[1,2]",
      "{not json",
      { ts: "not a date", event: "stream.retry", requestId: "req-9" },
    ];
    const text = runTimeline(lines);
    expect(text.status).toBe(0);
    expect(text.stdout).toContain("Parse errors: 1");
    expect(text.stdout).toContain("req-9");
    expect(text.stdout).toContain("retries=[?/?]");
    const json = runTimeline(lines, "--json");
    expect(json.status).toBe(0);
    expect(JSON.parse(json.stdout).counts).toMatchObject({ "future.event": 1, "stream.retry": 1 });
  });

  test("legacy event formats stay readable and are labeled", () => {
    const lines = [
      { ts: ts(0), event: "conversation.evict", key: "old-key" },
      { ts: ts(1), event: "chat.discard_checkpoint", requestId: "req-1", storedCheckpointTurnCount: 2, currentTurnCount: 3 },
      { ts: ts(1), event: "chat.no_user_message", requestId: "req-1" },
      { ts: ts(2), event: "http.chat.error", requestId: "req-1", message: "legacy failure" },
      { ts: ts(3), event: "stream.checkpoint_committed", requestId: "req-1", stored: { checkpointTurnCount: 4, sessionScoped: true } },
    ];
    const text = runTimeline(lines);
    expect(text.status).toBe(0);
    expect(text.stdout).toContain("Legacy events (older log format):");
    expect(text.stdout).toMatch(/1\s+conversation\.evict/);
    expect(text.stdout).toContain("conversation.evict  key=old-key");
    expect(text.stdout).toContain("discardCheckpoint=");
    expect(text.stdout).toContain("NO_USER_MESSAGE");
    expect(text.stdout).toContain('error="legacy failure"');
    expect(text.stdout).toContain("checkpointCommitted(turns=4, sessionScoped=true)");
    const summary = JSON.parse(runTimeline(lines, "--json").stdout);
    expect(summary.legacyCounts).toEqual({ "conversation.evict": 1, "chat.discard_checkpoint": 1, "chat.no_user_message": 1 });
    expect(summary.notableCounts["conversation.evict"]).toBeUndefined();
  });
});

describe("protobuf schema generation", () => {
  const repo = fileURLToPath(new URL(".", import.meta.url));
  const generated: string[] = [];
  afterEach(() => {
    for (const dir of generated.splice(0)) {
      for (const name of ["agent_pb.ts", "aiserver_pb.ts"]) if (existsSync(join(dir, name))) unlinkSync(join(dir, name));
      rmdirSync(dir);
    }
  });
  const generate = () => {
    const dir = mkdtempSync(join(tmpdir(), "cursor-proto-gen-"));
    generated.push(dir);
    const result = spawnSync(process.execPath, [join(repo, "scripts", "generate-proto.mjs"), dir], { encoding: "utf8", timeout: 60_000 });
    expect(result.status, result.stderr).toBe(0);
    return { agent: readFileSync(join(dir, "agent_pb.ts"), "utf8"), aiserver: readFileSync(join(dir, "aiserver_pb.ts"), "utf8") };
  };

  test("tracked schema generates identical output twice with the pinned plugin", () => {
    const first = generate();
    const second = generate();
    expect(second).toEqual(first);
    expect(first.agent).toContain('@generated by protoc-gen-es v2.10.2 with parameter "target=ts,import_extension=js,ts_nocheck=true"');
    expect(first.agent).toContain("export const file_agent: GenFile");
    expect(first.agent).toContain("export const AgentService: GenService<{");
    expect(first.agent).toMatch(/run: \{\s*methodKind: "bidi_streaming";/);
    expect(first.aiserver).toContain("export const file_aiserver: GenFile");
  }, 120_000);

  const pin = JSON.parse(readFileSync(join(repo, "proto", "schema", "source.json"), "utf8"));
  const agentDir = process.env.CURSOR_AGENT_DIR ?? join(homedir(), ".local", "share", "cursor-agent", "versions", pin.cursorAgentVersion);
  test.skipIf(!existsSync(join(agentDir, "index.js")))("extraction from the pinned cursor-agent matches the tracked schema", () => {
    const result = spawnSync(process.execPath, [join(repo, "scripts", "extract-agent-proto.mjs"), "--agent-dir", agentDir, "--check"], { encoding: "utf8", timeout: 120_000 });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Schema up to date (agent.proto, aiserver.proto).");
  }, 120_000);
});
