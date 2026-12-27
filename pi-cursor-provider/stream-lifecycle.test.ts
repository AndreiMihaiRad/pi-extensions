import {
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";
import { EventEmitter } from "node:events";
import { type ChildProcess, type spawn } from "node:child_process";
import { type IncomingMessage, type ServerResponse } from "node:http";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  AgentClientMessageSchema,
  AgentServerMessageSchema,
  ConversationStateStructureSchema,
  ExecServerMessageSchema,
  InteractionUpdateSchema,
  KvServerMessageSchema,
  McpArgsSchema,
  SetBlobArgsSchema,
  TextDeltaUpdateSchema,
  ThinkingDeltaUpdateSchema,
  type AgentServerMessage,
} from "./proto/agent_pb.ts";
import {
  __testInternals,
  cleanupSessionState,
  deriveBridgeKeyFromSessionId,
  deriveConversationKeyFromSessionId,
  setBridgeFactoryForTests,
  stopProxy,
  writeSSEStreamForTests,
  type BridgeFactory,
} from "./proxy.ts";

beforeEach(() => {
  vi.stubEnv("PI_CURSOR_PROVIDER_DEBUG", "0");
  setBridgeFactoryForTests(() => {
    let alive = true;
    return {
      get alive() { return alive; },
      proc: { kill: () => { alive = false; return true; } },
      write() {}, end() { alive = false; }, unref() {}, onData() {},
      onClose(callback) { queueMicrotask(() => { alive = false; callback(0); }); },
      getStderr: () => ({}),
    };
  });
});

afterEach(() => {
  stopProxy();
  setBridgeFactoryForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function frameServerMessage(message: AgentServerMessage): Buffer {
  const bytes = toBinary(AgentServerMessageSchema, message);
  const frame = Buffer.alloc(5 + bytes.length);
  frame.writeUInt32BE(bytes.length, 1);
  frame.set(bytes, 5);
  return frame;
}

class ControlledBridge implements ReturnType<BridgeFactory> {
  alive = true;
  status = 200;
  readonly write = vi.fn((_data: Uint8Array) => {});
  readonly end = vi.fn();
  readonly unref = vi.fn();
  readonly proc = { kill: vi.fn(() => { this.alive = false; return true; }) };
  private dataCallback?: (chunk: Buffer) => void;
  private closeCallback?: (code: number) => void;
  onData(callback: (chunk: Buffer) => void): void { this.dataCallback = callback; }
  onClose(callback: (code: number) => void): void { this.closeCallback = callback; }
  getStderr(): { responseHeaders: { status: number; grpcStatus: null } } {
    return { responseHeaders: { status: this.status, grpcStatus: null } };
  }
  emitChunk(chunk: Buffer): void { this.dataCallback?.(chunk); }
  emit(message: AgentServerMessage): void { this.emitChunk(frameServerMessage(message)); }
  emitRetryableError(): void { this.emitEnd({ code: "unavailable", message: "synthetic" }); }
  emitEnd(error?: { code: string; message: string }): void {
    const bytes = Buffer.from(JSON.stringify({ error }));
    const frame = Buffer.alloc(5 + bytes.length);
    frame[0] = 2;
    frame.writeUInt32BE(bytes.length, 1);
    frame.set(bytes, 5);
    this.emitChunk(frame);
  }
  emitClose(code: number): void { this.alive = false; this.closeCallback?.(code); }
}

function checkpointMessage(label: string): AgentServerMessage {
  return create(AgentServerMessageSchema, { message: {
    case: "conversationCheckpointUpdate",
    value: create(ConversationStateStructureSchema, { agentType: label }),
  } });
}

function deltaMessage(kind: "text" | "reasoning", text: string): AgentServerMessage {
  return create(AgentServerMessageSchema, { message: {
    case: "interactionUpdate",
    value: create(InteractionUpdateSchema, { message: kind === "text"
      ? { case: "textDelta", value: create(TextDeltaUpdateSchema, { text }) }
      : { case: "thinkingDelta", value: create(ThinkingDeltaUpdateSchema, { text }) },
    }),
  } });
}

function streamHarness(sessionId = "synthetic-lifecycle", retryLimit?: string, firstTurn = false) {
  const bridgeKey = deriveBridgeKeyFromSessionId(sessionId);
  const convKey = deriveConversationKeyFromSessionId(sessionId);
  const bridge = new ControlledBridge();
  setBridgeFactoryForTests(() => bridge);
  const { heartbeatTimer } = __testInternals.startBridge("synthetic", new Uint8Array(), bridgeKey);
  const retries: ControlledBridge[] = [];
  setBridgeFactoryForTests(() => {
    const next = new ControlledBridge();
    retries.push(next);
    return next;
  });
  const state = {
    conversationId: "old-conversation",
    checkpoint: firstTurn ? null : toBinary(ConversationStateStructureSchema, create(ConversationStateStructureSchema, { agentType: "initial", turns: [new Uint8Array([42])] })),
    blobStore: new Map<string, Uint8Array>(),
  };
  __testInternals.conversationStates.set(convKey, state);
  const req = new EventEmitter();
  const output: string[] = [];
  const res = Object.assign(new EventEmitter(), {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead: vi.fn(() => { res.headersSent = true; }),
    write: vi.fn((chunk: string) => { output.push(chunk); return true; }),
    end: vi.fn(() => { res.writableEnded = true; }),
  });
  const currentTurn = { userText: "synthetic", images: [], steps: [] };
  writeSSEStreamForTests({
    bridge, heartbeatTimer, modelId: "default", bridgeKey, convKey,
    completedTurns: [], currentTurn, accessToken: "synthetic-token", retryLimit,
    req: req as IncomingMessage, res: res as unknown as ServerResponse,
    blobStore: new Map([["old-blob", new Uint8Array([1])]]),
  });
  return { sessionId, bridgeKey, convKey, bridge, retries, state, req, res, output, heartbeatTimer, currentTurn };
}

describe("shutdown stream lifecycle", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  test.each([false, true])("replacement isolates late callbacks (paused=%s)", (paused) => {
    const other = streamHarness("other");
    const a = streamHarness();
    const b = streamHarness();
    const initial = b.state.checkpoint;
    if (paused) {
      b.bridge.emit(create(AgentServerMessageSchema, { message: {
        case: "execServerMessage", value: create(ExecServerMessageSchema, { id: 1, execId: "pending", message: {
          case: "mcpArgs", value: create(McpArgsSchema, { toolCallId: "pending", name: "read", toolName: "read", args: {} }),
        } }),
      } }));
      expect(b.output.join("")).toContain('"finish_reason":"tool_calls"');
    }
    a.bridge.emit(checkpointMessage("stale"));
    if (paused) a.req.emit("close");
    a.bridge.emitClose(1);
    expect(b.state.checkpoint).toBe(initial);
    expect(b.retries).toHaveLength(0);
    expect(a.bridge.proc.kill).toHaveBeenCalledTimes(1);
    expect(__testInternals.sessionBridges.get(b.bridgeKey)).toBe(b.bridge);
    if (paused) expect(__testInternals.activeBridges.get(b.bridgeKey)?.bridge).toBe(b.bridge);
    expect(b.bridge.alive).toBe(true);
    expect(__testInternals.sessionBridges.get(other.bridgeKey)).toBe(other.bridge);
    expect(other.bridge.alive).toBe(true);
    stopProxy();
    b.bridge.emitClose(143);
    other.bridge.emitClose(143);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("shutdown terminates an active stream and clears timers and listeners", () => {
    const h = streamHarness();
    h.bridge.emit(deltaMessage("text", "visible-once"));
    expect(__testInternals.activeBridges.size).toBe(0); // Running, not paused for a tool.
    stopProxy();
    const killsAtShutdown = h.bridge.proc.kill.mock.calls.length;
    h.bridge.emitClose(143);
    stopProxy();
    expect(killsAtShutdown).toBe(1);
    expect(h.bridge.proc.kill).toHaveBeenCalledTimes(1);
    expect(h.res.end).toHaveBeenCalledTimes(1);
    expect(h.req.listenerCount("close")).toBe(0);
    expect(h.res.listenerCount("close")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(h.retries).toHaveLength(0);
    expect(__testInternals.conversationStates.size).toBe(0);
  });

  test("late checkpoint and failing close cannot corrupt replacement state or retry", () => {
    const h = streamHarness();
    stopProxy();
    const replacement = { conversationId: "replacement", checkpoint: null, blobStore: new Map<string, Uint8Array>() };
    __testInternals.conversationStates.set(h.convKey, replacement);
    h.bridge.emit(checkpointMessage("stale-checkpoint"));
    h.bridge.emit(create(AgentServerMessageSchema, { message: {
      case: "kvServerMessage", value: create(KvServerMessageSchema, { id: 1, message: {
        case: "setBlobArgs", value: create(SetBlobArgsSchema, { blobId: new Uint8Array([2]), blobData: new Uint8Array([3]) }),
      } }),
    } }));
    h.bridge.emitClose(1);
    expect(replacement.checkpoint).toBeNull();
    expect(replacement.blobStore.size).toBe(0);
    expect(h.retries).toHaveLength(0);
    expect(__testInternals.sessionBridges.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("late tool callback cannot repopulate active bridges after shutdown", () => {
    const h = streamHarness();
    stopProxy();
    h.bridge.emit(create(AgentServerMessageSchema, { message: {
      case: "execServerMessage", value: create(ExecServerMessageSchema, { id: 1, execId: "late-exec", message: {
        case: "mcpArgs", value: create(McpArgsSchema, { toolCallId: "late-tool", name: "read", toolName: "read", args: {} }),
      } }),
    } }));
    const activeAfterLateTool = __testInternals.activeBridges.size;
    h.bridge.emitClose(1);
    expect(activeAfterLateTool).toBe(0);
    expect(h.output.join("")).not.toContain("late-tool");
    expect(__testInternals.conversationStates.size).toBe(0);
    expect(h.retries).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("repeated session cleanup cancels once and arms one grace timer", async () => {
    const h = streamHarness();
    cleanupSessionState(h.sessionId);
    cleanupSessionState(h.sessionId);
    expect(h.bridge.write).toHaveBeenCalledTimes(2); // Run request + one cancel.
    expect(h.bridge.end).toHaveBeenCalledTimes(1);
    expect(__testInternals.sessionBridges.size).toBe(0);
    await vi.advanceTimersByTimeAsync(10_001);
    expect(h.bridge.proc.kill).toHaveBeenCalledTimes(1);
    h.bridge.emitClose(143);
    expect(h.retries).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("a disconnected bridge cannot roll back a replacement after it closes", () => {
    const old = streamHarness();
    old.req.emit("close");
    const next = streamHarness();
    next.bridge.emit(checkpointMessage("new"));
    next.bridge.emitEnd();
    next.bridge.emitClose(0);
    expect(__testInternals.sessionBridges.size).toBe(0);
    old.bridge.emit(checkpointMessage("stale"));
    old.bridge.emitClose(0);
    expect(fromBinary(ConversationStateStructureSchema, next.state.checkpoint!).agentType).toBe("new");
    expect(vi.getTimerCount()).toBe(0);
  });

  test("client disconnect still commits the final checkpoint and clears the grace timer", () => {
    const h = streamHarness();
    h.req.emit("close");
    h.req.emit("close");
    expect(h.bridge.end).toHaveBeenCalledTimes(1);
    expect(__testInternals.sessionBridges.size).toBe(0);
    h.bridge.emit(checkpointMessage("final"));
    h.bridge.emitClose(0);
    const committed = fromBinary(ConversationStateStructureSchema, h.state.checkpoint!);
    expect(committed.agentType).toBe("final");
    expect(h.bridge.proc.kill).not.toHaveBeenCalled();
    expect(h.retries).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("late retryable error cannot restart a stopped stream", () => {
    const h = streamHarness();
    stopProxy();
    __testInternals.conversationStates.set(h.convKey, { ...h.state, conversationId: "replacement", blobStore: new Map() });
    h.bridge.emitRetryableError();
    h.bridge.emitClose(143);
    expect(h.retries).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("shutdown clears pending graceful termination timers and kills only once", async () => {
    const h = streamHarness();
    __testInternals.activeBridges.set(h.bridgeKey, {
      bridge: h.bridge, heartbeatTimer: h.heartbeatTimer, blobStore: new Map(), mcpTools: [],
      pendingExecs: [], currentTurn: h.currentTurn, lastTotalTokens: 0,
    });
    cleanupSessionState(h.sessionId); // end() need not mean that the child exited.
    stopProxy();
    const killsAtShutdown = h.bridge.proc.kill.mock.calls.length;
    h.bridge.emitClose(143);
    await vi.advanceTimersByTimeAsync(10_001);
    expect(killsAtShutdown).toBe(1);
    expect(h.bridge.proc.kill).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(h.retries).toHaveLength(0);
  });
});

describe("stream replay safety", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  test.each(["text", "reasoning"] as const)("crash after %s output fails without replay or duplicate output", (kind) => {
    const h = streamHarness();
    h.bridge.emit(deltaMessage(kind, "visible-once"));
    h.bridge.emitClose(1);
    expect(h.retries).toHaveLength(0);
    expect(h.output.join("").match(/visible-once/g)).toHaveLength(1);
    expect(h.output.join("")).toContain('"code":"bridge_terminated"');
    expect(h.output.join("")).not.toContain('"finish_reason":"error"');
    expect(h.res.end).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  test.each([
    [undefined, 2], ["0", 0], ["1", 1], ["3", 3], ["-1", 2], ["1x", 2],
    ["", 2], ["1.5", 2], ["9007199254740992", 2],
  ] as const)("retry budget %s allows exactly %i retries", (raw, expected) => {
    const h = streamHarness(undefined, raw);
    for (let i = 0; i <= expected; i++) {
      const attempt = i === 0 ? h.bridge : h.retries[i - 1]!;
      attempt.emitClose(1);
      expect(h.retries).toHaveLength(Math.min(i + 1, expected));
    }
    expect(h.res.end).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  test.each([true, false])("retry replays only the pre-turn snapshot (first=%s)", first => {
    const h = streamHarness(undefined, undefined, first);
    h.bridge.emit(checkpointMessage("partial"));
    h.bridge.emitRetryableError();
    h.bridge.emitClose(1);
    expect(h.retries).toHaveLength(1);
    const retry = h.retries[0]!;
    const frame = retry.write.mock.calls[0]![0];
    const { message } = fromBinary(AgentClientMessageSchema, frame.subarray(5));
    if (message.case !== "runRequest") throw new Error("Expected retry Run");
    const { conversationState, action } = message.value;
    expect(conversationState?.agentType).toBe(first ? "pi" : "initial");
    expect(conversationState?.turns.map(bytes => [...bytes])).toEqual(first ? [] : [[42]]);
    if (action?.action.case !== "userMessageAction") throw new Error("Expected user action");
    expect(action.action.value.userMessage?.text).toBe("synthetic");
    expect(retry.write).toHaveBeenCalledTimes(1);
    const selected = action.action.value.userMessage?.conversationStateBlobId;
    if (!selected) throw new Error("Missing selected context");
    retry.emitEnd();
    retry.emitClose(0);
    expect(h.state.blobStore.has(Buffer.from(selected).toString("hex"))).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("a failing close after a visible tool call never replays it", () => {
    const h = streamHarness();
    h.bridge.emit(create(AgentServerMessageSchema, { message: {
      case: "execServerMessage", value: create(ExecServerMessageSchema, { id: 1, execId: "paused", message: {
        case: "mcpArgs", value: create(McpArgsSchema, { toolCallId: "visible-tool", name: "read", toolName: "read", args: {} }),
      } }),
    } }));
    h.bridge.emitClose(1);
    expect(h.output.join("").match(/visible-tool/g)).toHaveLength(1);
    expect(h.retries).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("zero also disables Connect retries", () => {
    const h = streamHarness(undefined, "0");
    h.bridge.emitRetryableError();
    h.bridge.emitClose(0);
    expect(h.retries).toHaveLength(0);
    expect(h.output.join("")).toContain("unavailable");
    expect(vi.getTimerCount()).toBe(0);
  });

  test("independently drives a failed attempt and a split-frame retry to completion", () => {
    const h = streamHarness();
    h.bridge.status = 503;
    h.bridge.emitRetryableError();
    expect(h.retries).toHaveLength(0);
    h.bridge.emitClose(1);
    expect(h.retries).toHaveLength(1);
    const retry = h.retries[0]!;
    expect(retry.getStderr().responseHeaders.status).toBe(200);
    expect(h.bridge.getStderr().responseHeaders.status).toBe(503);
    expect(h.bridge.write).toHaveBeenCalledTimes(1);
    const request = Buffer.from(retry.write.mock.calls[0]![0]);
    expect(request.readUInt32BE(1)).toBe(request.length - 5);
    expect(fromBinary(AgentClientMessageSchema, request.subarray(5)).message.case).toBe("runRequest");
    const frame = frameServerMessage(deltaMessage("text", "retry-only"));
    retry.emitChunk(frame.subarray(0, 3));
    expect(h.output.join("")).not.toContain("retry-only");
    retry.emitChunk(frame.subarray(3));
    retry.emitEnd();
    retry.emitClose(0);
    expect(h.output.join("").match(/retry-only/g)).toHaveLength(1);
    expect(h.output.join("")).toContain('"finish_reason":"stop"');
    expect(h.res.end).toHaveBeenCalledTimes(1);
    expect(__testInternals.sessionBridges.has(h.bridgeKey)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("crash before any output still retries from the checkpoint", () => {
    const h = streamHarness();
    h.bridge.emitClose(1);
    expect(h.retries).toHaveLength(1);
    stopProxy();
    h.retries[0]!.emitClose(143);
    expect(vi.getTimerCount()).toBe(0);
  });
});

function mockChildProcess() {
  const pipe = () => Object.assign(new EventEmitter(), {
    write: vi.fn(() => true), end: vi.fn(), destroy: vi.fn(),
  });
  const proc = Object.assign(new EventEmitter(), {
    stdin: pipe(), stdout: pipe(), stderr: pipe(), kill: vi.fn(() => true), unref: vi.fn(),
  });
  const launch = vi.fn((_command: string, _args?: unknown, _options?: unknown) => proc as unknown as ChildProcess);
  return { proc, launch, spawn: launch as unknown as typeof spawn };
}

describe("bridge process failures", () => {
  const options = { accessToken: "synthetic-token", rpcPath: "/synthetic" };

  test("drains HTTP headers arriving between child exit and pipe close", async () => {
    const child = mockChildProcess();
    const bridge = __testInternals.spawnBridge(options, child.spawn);
    const closed = vi.fn(() => bridge.getStderr().responseHeaders?.status);
    bridge.onClose(closed);
    child.proc.emit("exit", 0);
    await Promise.resolve();
    expect(closed).not.toHaveBeenCalled();
    child.proc.stderr.emit("data", Buffer.from('{"type":"response_headers","status":503}\n'));
    child.proc.emit("close", 0);
    await Promise.resolve();
    expect(closed).toHaveReturnedWith(503);
  });

  test("uses the current Node executable rather than PATH; Bun retains named Node", () => {
    const child = mockChildProcess();
    const bridge = __testInternals.spawnBridge(options, child.spawn);
    expect(child.launch.mock.calls[0]?.[0]).toBe(process.execPath);
    expect(__testInternals.bridgeNodeExecutable({ ...process.versions, bun: "synthetic" }, "/bun")).toBe("node");
    child.proc.emit("exit", 0);
    expect(bridge.alive).toBe(false);
  });

  test.each(["process", "stdin"])("asynchronous %s errors close exactly once without uncaught exceptions", async (source) => {
    const child = mockChildProcess();
    const bridge = __testInternals.spawnBridge(options, child.spawn);
    const closed = vi.fn();
    bridge.onClose(closed);
    const emitter = source === "process" ? child.proc : child.proc.stdin;
    expect(() => emitter.emit("error", new Error("synthetic-sensitive-error"))).not.toThrow();
    child.proc.stdin.emit("error", new Error("late pipe error"));
    child.proc.emit("error", new Error("late spawn error"));
    child.proc.emit("exit", 1);
    child.proc.emit("close", 1);
    await Promise.resolve();
    expect(closed).toHaveBeenCalledExactlyOnceWith(1);
    expect(child.proc.kill).toHaveBeenCalledTimes(1);
    expect(bridge.alive).toBe(false);
    expect(JSON.stringify(bridge.getStderr())).not.toContain("synthetic-sensitive-error");
    const writes = child.proc.stdin.write.mock.calls.length;
    bridge.write(new Uint8Array([1]));
    bridge.end();
    expect(child.proc.stdin.write.mock.calls.length).toBe(writes);
  });

  test("an error before close registration is delivered exactly once", async () => {
    const child = mockChildProcess();
    const bridge = __testInternals.spawnBridge(options, child.spawn);
    child.proc.emit("error", new Error("synthetic"));
    await Promise.resolve();
    const closed = vi.fn();
    bridge.onClose(closed);
    child.proc.emit("close", -2);
    await Promise.resolve();
    expect(closed).toHaveBeenCalledExactlyOnceWith(1);
  });

  test("synchronous initial stdin failure is routed through close handling", async () => {
    const child = mockChildProcess();
    child.proc.stdin.write.mockImplementation(() => { throw new Error("synthetic"); });
    const bridge = __testInternals.spawnBridge(options, child.spawn);
    const closed = vi.fn();
    bridge.onClose(closed);
    await Promise.resolve();
    expect(closed).toHaveBeenCalledExactlyOnceWith(1);
    expect(child.proc.kill).toHaveBeenCalledTimes(1);
  });

  test("normal child exit and close produce one successful notification", async () => {
    const child = mockChildProcess();
    const bridge = __testInternals.spawnBridge(options, child.spawn);
    const closed = vi.fn();
    bridge.onClose(closed);
    child.proc.emit("exit", 0);
    child.proc.emit("close", 0);
    child.proc.stdin.emit("error", new Error("late pipe shutdown"));
    await Promise.resolve();
    expect(closed).toHaveBeenCalledExactlyOnceWith(0);
    expect(child.proc.kill).not.toHaveBeenCalled();
  });
});

