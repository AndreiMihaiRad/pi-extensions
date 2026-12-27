import { afterEach, describe, expect, test, vi } from "vitest";
import { createHash } from "node:crypto";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  AgentClientMessageSchema,
  AgentServerMessageSchema,
  ConversationStateStructureSchema,
  type ExecServerMessage,
  ExecServerMessageSchema,
} from "./proto/agent_pb.js";
import { __testInternals, buildCursorRequest } from "./proxy.js";
import {
  buildMcpToolDefinitions,
  handleExecMessage,
  mcpToolErrorFrame,
  mcpToolResultFrame,
  type PendingExec,
} from "./tool-dispatch.js";

const REQUEST_CONTEXT_REPLY_HEX = [
  "000000008912860108025281010a7f0a7d3a7b0a0472656164120b5265616420612066696c651a5c2a5a0a100a047479",
  "706512081a066f626a6563740a2e0a0a70726f7065727469657312202a1e0a1c0a047061746812142a120a100a047479",
  "706512081a06737472696e670a160a087265717569726564120a32080a061a0470617468220270692a0472656164",
].join("");
const BUILD_CURSOR_REQUEST_DIGESTS = {
  request: "705a262b84aeadea80d11617bc4c3be4f66b8bffc11e498a40fdb806b70fad41",
  blobs: [
    "5171ed7296086019f049b5dc3cd18ee5a88b3d7192e86ff3bb1ccecc76bef36e",
    "7e7c1460762cce74e871a2ccc447b96b79d25ef3fd277e380d94e385312db3ec",
    "93ea73729605a09a9f80b7d23d608ba4a284afe5c91fd6eee5ae744d0ca87773",
    "c58f7286826f9d65adfd50ba82b4d90a321cce6e91f590cb8f97027153e4a44e",
    "cd01e2a747e3b337ccf35b4a0e98f7532c95f7282dbf8229ae0811f4b94cbb64",
    "dfe39bf9e7253a4b61c3b4cac00d6f9bf19d9c2810f370730007bcdb46f51d81",
  ],
};

// Strip the 5-byte Connect envelope (flags + big-endian length).
function unframe(frame: Uint8Array): Uint8Array {
  const len = new DataView(frame.buffer, frame.byteOffset).getUint32(1);
  return frame.subarray(5, 5 + len);
}

// Length-delimited tag for any field number below 2048.
function tagFor(no: number): number[] {
  return no < 16 ? [(no << 3) | 2] : tag(no, 2);
}

// Two-byte tag for field numbers 16..2047.
function tag(no: number, wireType: number): number[] {
  const v = (no << 3) | wireType;
  return [(v & 0x7f) | 0x80, v >> 7];
}

function dispatch(
  execMsg: ExecServerMessage,
  mcpTools: Parameters<typeof handleExecMessage>[1]["mcpTools"],
  sendFrame: (frame: Uint8Array) => void,
  onMcpExec: (exec: PendingExec) => void,
): void {
  handleExecMessage(execMsg, { mcpTools, sendFrame, onMcpExec, log: () => {} });
}

function handle(wire: number[]): Uint8Array[] {
  const execMsg = fromBinary(ExecServerMessageSchema, new Uint8Array(wire));
  const frames: Uint8Array[] = [];
  handleExecMessage(execMsg, {
    mcpTools: [],
    sendFrame: (frame) => frames.push(frame),
    onMcpExec: () => {
      throw new Error("unexpected MCP exec");
    },
    log: () => {},
  });
  return frames;
}

// Schema-independent protobuf field walk: [field number, wire type, raw value].
// Length-delimited data keeps its length prefix, matching protobuf-es $unknown.
function rawFields(bytes: Uint8Array): Array<[number, number, number[]]> {
  const fields: Array<[number, number, number[]]> = [];
  let pos = 0;
  const varint = () => {
    let result = 0;
    let shift = 0;
    for (;;) {
      if (pos >= bytes.length) throw new Error("truncated varint");
      const b = bytes[pos++]!;
      result += (b & 0x7f) * 2 ** shift;
      if (b < 0x80) return result;
      shift += 7;
    }
  };
  while (pos < bytes.length) {
    const key = varint();
    const no = Math.floor(key / 8);
    const wireType = key % 8;
    const start = pos;
    if (wireType === 0) varint();
    else if (wireType === 2) {
      // Read the length before advancing; `pos += varint()` would use the stale pos.
      const length = varint();
      pos += length;
    }
    else if (wireType === 1) pos += 8;
    else if (wireType === 5) pos += 4;
    else throw new Error(`unsupported wire type ${wireType}`);
    fields.push([no, wireType, [...bytes.subarray(start, pos)]]);
  }
  return fields;
}

// Exec reply as id plus every other field, decoded without the generated schema.
function resultFields(frame: Uint8Array) {
  const outer = rawFields(unframe(frame));
  expect(outer.map(([no, wt]) => [no, wt])).toEqual([[2, 2]]);
  const execBytes = Uint8Array.from(outer[0]![2]);
  const inner = rawFields(execBytes.subarray(execBytes[0]! < 0x80 ? 1 : 2));
  const id = inner.find(([no]) => no === 1);
  return {
    id: id ? id[2][0] : undefined,
    fields: inner.filter(([no]) => no !== 1),
  };
}

describe("handleExecMessage with exec types missing from the bundled schema", () => {
  afterEach(() => vi.restoreAllMocks());

  // RPC-01: local 4ebc8d9 fallbacks (README attribution: cursor-agent
  // 2026.12.10, not independently verified). Raw keys, no encoder oracle.
  test.each([[52, 0xa2, 0x03, 0xba, 0x03], [60, 0xe2, 0x03, 0xca, 0x03]])(
    "serializes the exact asymmetric reply for field %i", (_, low, high, resultLow, resultHigh) => {
      const frames = handle([0x08, 7, low, high, 0]);
      expect(frames).toHaveLength(1);
      // Connect data, outer exec field 2, id 7, then empty result 55 or 57.
      const prefix = [0, 0, 0, 0, 7, 0x12, 5, 0x08, 7];
      expect([...frames[0]!]).toEqual([...prefix, resultLow, resultHigh, 0]);
      expect([...frames[0]!]).not.toEqual([...prefix, low, high, 0]);
    },
  );

  test("distinguishes generated MCP tag 11 from mismatched tag 12 (agent_pb 2251c60)", () => {
    const decode = (key: number) => fromBinary(ExecServerMessageSchema, Uint8Array.of(key, 0)).message.case;
    expect(decode(0x5a)).toBe("mcpArgs");
    expect(decode(0x62)).toBeUndefined();
  });

  test("answers mcp_state_exec_args quietly and ignores flag fields", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // id = 7, mcp_state_exec_args (36) = {}, accept_hook_additional_contexts (55) = true
    const frames = handle([0x08, 0x07, ...tag(36, 2), 0x00, ...tag(55, 0), 0x01]);
    expect(frames).toHaveLength(1);
    expect(resultFields(frames[0]!)).toEqual({ id: 7, fields: [[36, 2, [0]]] });
    expect(error).not.toHaveBeenCalled();
  });

  test("uses the result field when it differs from the request field", () => {
    // mini_swe_agent_bash_args (52) is answered on field 55; machine_id (57) is ignored.
    const frames = handle([0x08, 0x03, ...tag(57, 2), 0x01, 0x61, ...tag(52, 2), 0x00]);
    expect(frames).toHaveLength(1);
    expect(resultFields(frames[0]!)).toEqual({ id: 3, fields: [[55, 2, [0]]] });
  });

  test("warns once and sends nothing for an unmapped request", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const wire = [0x08, 0x01, ...tag(99, 2), 0x00];
    expect(fromBinary(ExecServerMessageSchema, new Uint8Array(wire)).message.case).toBeUndefined();
    expect(handle(wire)).toHaveLength(0);
    expect(handle(wire)).toHaveLength(0);
    expect(error).toHaveBeenCalledTimes(1);
  });
});

// RPC-04: each request case is answered on its own generated result case,
// correlated by id and exec_id; nothing else is ever guessed.
describe("typed exec replies", () => {
  afterEach(() => vi.restoreAllMocks());

  // Literal so a schema or table change cannot silently re-route a reply.
  const RESULT_CASES: Array<[number, string, string]> = [
    [2, "shellArgs", "shellResult"], [3, "writeArgs", "writeResult"],
    [4, "deleteArgs", "deleteResult"], [5, "grepArgs", "grepResult"],
    [7, "readArgs", "readResult"], [8, "lsArgs", "lsResult"],
    [9, "diagnosticsArgs", "diagnosticsResult"], [10, "requestContextArgs", "requestContextResult"],
    [14, "shellStreamArgs", "shellStream"], [16, "backgroundShellSpawnArgs", "backgroundShellSpawnResult"],
    [17, "listMcpResourcesExecArgs", "listMcpResourcesExecResult"],
    [18, "readMcpResourceExecArgs", "readMcpResourceExecResult"],
    [20, "fetchArgs", "fetchResult"], [21, "recordScreenArgs", "recordScreenResult"],
    [22, "computerUseArgs", "computerUseResult"], [23, "writeShellStdinArgs", "writeShellStdinResult"],
    [27, "executeHookArgs", "executeHookResult"], [28, "subagentArgs", "subagentResult"],
    [29, "redactedReadArgs", "redactedReadResult"], [30, "forceBackgroundShellArgs", "forceBackgroundShellResult"],
    [31, "forceBackgroundSubagentArgs", "forceBackgroundSubagentResult"],
    [36, "mcpStateExecArgs", "mcpStateExecResult"], [37, "subagentAwaitArgs", "subagentAwaitResult"],
    [38, "smartModeClassifierArgs", "smartModeClassifierResult"],
    [40, "canvasDiagnosticsArgs", "canvasDiagnosticsResult"],
    [41, "shellAllowlistPrecheckArgs", "shellAllowlistPrecheckResult"],
    [42, "mcpAllowlistPrecheckArgs", "mcpAllowlistPrecheckResult"],
    [43, "webFetchAllowlistPrecheckArgs", "webFetchAllowlistPrecheckResult"],
    [44, "gitDiffRequest", "gitDiffResponse"], [52, "miniSweAgentBashArgs", "miniSweAgentBashResult"],
    [53, "conversationSearchArgs", "conversationSearchResult"],
    [54, "agentStoreConflictArgs", "agentStoreConflictResult"],
    [60, "computerUseEndTurnArgs", "computerUseEndTurnResult"],
  ];

  test("the table covers every request case except MCP tool calls", () => {
    const cases = ExecServerMessageSchema.fields.filter((f) => f.oneof?.name === "message");
    expect(cases.map((f) => f.localName).filter((n) => n !== "mcpArgs").sort())
      .toEqual(RESULT_CASES.map(([, request]) => request).sort());
  });

  test.each(RESULT_CASES)("field %i %s is answered with %s", (no, request, result) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // id = 9, exec_id = "e-9", the request with empty args, machine_id = "m".
    const wire = [0x08, 9, 0x7a, 3, ...new TextEncoder().encode("e-9"), ...tagFor(no), 0, ...tag(57, 2), 1, 0x6d];
    expect(fromBinary(ExecServerMessageSchema, new Uint8Array(wire)).message.case).toBe(request);
    const frames = handle(wire);
    expect(frames).toHaveLength(1);
    const reply = fromBinary(AgentClientMessageSchema, unframe(frames[0]!));
    if (reply.message.case !== "execClientMessage") throw new Error("Expected exec reply");
    const exec = reply.message.value;
    expect([exec.id, exec.execId, exec.message.case]).toEqual([9, "e-9", result]);
    expect(exec.$unknown).toBeUndefined();
    expect(exec.message.value?.$unknown).toBeUndefined();
    expect(error).not.toHaveBeenCalled();
  });

  test("metadata-only messages get no reply and no warning", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // id, exec_id, span_context (19), accept_hook (55), machine_id (57), flags 58 and 59.
    const wire = [0x08, 4, 0x7a, 1, 0x65, ...tag(19, 2), 0, ...tag(55, 0), 1, ...tag(57, 2), 1, 0x6d,
      ...tag(58, 0), 1, ...tag(59, 0), 1];
    const execMsg = fromBinary(ExecServerMessageSchema, new Uint8Array(wire));
    expect([execMsg.message.case, execMsg.$unknown]).toEqual([undefined, undefined]);
    expect(handle(wire)).toHaveLength(0);
    expect(error).not.toHaveBeenCalled();
  });

  test("an unimplemented named case gets no guessed reply and warns once", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // A case a future schema might add; the proxy must not derive a result name from it.
    const execMsg = {
      ...create(ExecServerMessageSchema, { id: 5, execId: "future" }),
      message: { case: "futureToolArgs", value: {} },
    } as unknown as ExecServerMessage;
    const frames: Uint8Array[] = [];
    for (let i = 0; i < 2; i++) {
      handleExecMessage(execMsg, {
        mcpTools: [],
        sendFrame: (frame) => frames.push(frame),
        onMcpExec: () => {
          throw new Error("unexpected MCP exec");
        },
        log: () => {},
      });
    }
    expect(frames).toHaveLength(0);
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0]![0])).toContain("futureToolArgs");
  });

  // CLEAN-03: the empty-result lookup checks own keys, so a case named after an
  // Object.prototype member is not mistaken for a table entry.
  test.each(["toString", "constructor", "__proto__"])("a case named %s is unhandled, not looked up", (name) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const execMsg = {
      ...create(ExecServerMessageSchema, { id: 6, execId: "proto" }),
      message: { case: name, value: {} },
    } as unknown as ExecServerMessage;
    const frames: Uint8Array[] = [];
    expect(() => handleExecMessage(execMsg, {
      mcpTools: [], sendFrame: (frame) => frames.push(frame), onMcpExec: () => {}, log: () => {},
    })).not.toThrow();
    expect(frames).toHaveLength(0);
    expect(String(error.mock.calls[0]![0])).toContain(`"${name}"`);
  });

  // Malformed bytes never reach dispatch: decoding throws first, and the proxy's
  // frame handler logs and drops the message (see attachAttemptFrames).
  test.each([
    ["truncated request payload", [0x08, 1, ...tag(7, 2), 5, 0x0a]],
    ["wrong wire type for a request case", [0x08, 1, ...tag(7, 0), 1]],
  ])("%s fails decoding", (_, wire) => {
    expect(() => fromBinary(ExecServerMessageSchema, new Uint8Array(wire))).toThrow();
  });
});

// RPC-03: wire expectations recorded with the pre-regeneration agent_pb.ts
// (2251c60) and kept literal, so a regenerated schema cannot change what the
// provider sends or how it reads Cursor's messages without failing here.
describe("wire stability across schema regeneration", () => {
  afterEach(() => vi.restoreAllMocks());

  const EMPTY_RESULT_FIELDS: Array<[number, number]> = [
    [27, 27], [28, 28], [29, 29], [30, 30], [31, 31], [36, 36], [37, 37], [38, 38], [40, 40],
    [41, 41], [42, 42], [43, 43], [44, 44], [52, 55], [53, 53], [54, 54], [60, 57],
  ];
  test.each(EMPTY_RESULT_FIELDS)("exec request field %i gets an empty result on field %i", (request, result) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const frames = handle([0x08, 0x07, ...tag(request, 2), 0x00]);
    expect(frames).toHaveLength(1);
    expect([...frames[0]!]).toEqual([0, 0, 0, 0, 7, 0x12, 5, 0x08, 7, ...tag(result, 2), 0]);
    expect(error).not.toHaveBeenCalled();
  });

  test("every exec request case in the generated schema gets exactly one reply", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const cases = ExecServerMessageSchema.fields.filter((f) => f.oneof?.name === "message");
    expect(cases.length).toBeGreaterThan(30);
    for (const field of cases) {
      const frames: Uint8Array[] = [];
      const execs: unknown[] = [];
      const execMsg = fromBinary(ExecServerMessageSchema, Uint8Array.from([0x08, 0x01, ...tagFor(field.number), 0x00]));
      expect(execMsg.message.case).toBe(field.localName);
      dispatch(execMsg, [], (frame: Uint8Array) => frames.push(frame), (exec: unknown) => execs.push(exec));
      expect([field.name, frames.length + execs.length]).toEqual([field.name, 1]);
    }
    expect(error).not.toHaveBeenCalled();
  });

  const str = (text: string) => [...new TextEncoder().encode(text)];
  const ld = (no: number, data: number[]) => [(no << 3) | 2, data.length, ...data];

  test("decodes MCP arguments from literal google.protobuf.Value bytes", () => {
    // Value: string_value (3) "a"; number_value (2) 2.0; struct_value (5) {k: bool_value (4) true}.
    const stringValue = ld(3, str("a"));
    const numberValue = [0x11, 0, 0, 0, 0, 0, 0, 0, 0x40];
    const structValue = ld(5, ld(1, [...ld(1, str("k")), ...ld(2, [0x20, 0x01])]));
    const entry = (key: string, value: number[]) => ld(2, [...ld(1, str(key)), ...ld(2, value)]);
    const mcpArgs = [
      ...ld(1, str("read")),
      ...entry("path", stringValue),
      ...entry("n", numberValue),
      ...entry("o", structValue),
      ...ld(3, str("tc")),
      ...ld(5, str("read")),
    ];
    const execs: any[] = [];
    const execMsg = fromBinary(ExecServerMessageSchema, Uint8Array.from([0x08, 0x07, ...ld(11, mcpArgs)]));
    dispatch(execMsg, [], () => { throw new Error("unexpected frame"); }, (exec: any) => execs.push(exec));
    expect(execs).toHaveLength(1);
    expect(execs[0]).toMatchObject({ execMsgId: 7, toolCallId: "tc", toolName: "read" });
    expect(JSON.parse(execs[0].decodedArgs)).toEqual({ path: "a", n: 2, o: { k: true } });
  });

  test("request context reply carries the exact tool definition bytes", () => {
    const tools = buildMcpToolDefinitions([{
      type: "function",
      function: {
        name: "read",
        description: "Read a file",
        parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
    }]);
    const frames: Uint8Array[] = [];
    // request_context_args (10) = {}
    const execMsg = fromBinary(ExecServerMessageSchema, Uint8Array.from([0x08, 0x02, 0x52, 0x00]));
    dispatch(execMsg, tools, (frame: Uint8Array) => frames.push(frame), () => {});
    expect(frames).toHaveLength(1);
    expect(Buffer.from(frames[0]!).toString("hex")).toBe(REQUEST_CONTEXT_REPLY_HEX);
  });

  // REF-04: MCP results sent on tool resume and non-streaming rejection.
  const pending: PendingExec = { execId: "e", execMsgId: 3, toolCallId: "t", toolName: "x", decodedArgs: "{}" };
  test("MCP tool result frame is byte-exact", () => {
    // protobuf-es writes in field-number order:
    // exec(2){ id 3, mcp_result(11){ success(1){ content(1){ text(1){ text(1) "ok" } } } }, exec_id(15) "e" }
    expect([...mcpToolResultFrame(pending, "ok")]).toEqual([
      0, 0, 0, 0, 19, 0x12, 17, 0x08, 3,
      0x5a, 10, 0x0a, 8, 0x0a, 6, 0x0a, 4, 0x0a, 2, 0x6f, 0x6b, 0x7a, 1, 0x65,
    ]);
  });

  test("MCP tool error frame is byte-exact", () => {
    // exec(2){ id 3, mcp_result(11){ error(2){ error(1) "no" } }, exec_id(15) "e" }
    expect([...mcpToolErrorFrame(pending, "no")]).toEqual([
      0, 0, 0, 0, 15, 0x12, 13, 0x08, 3, 0x5a, 6, 0x12, 4, 0x0a, 2, 0x6e, 0x6f, 0x7a, 1, 0x65,
    ]);
  });

  test("checkpoint updates are re-encoded byte for byte, including unknown fields", () => {
    const checkpoint = toBinary(ConversationStateStructureSchema, create(ConversationStateStructureSchema, {
      mode: 1,
      tokenDetails: { usedTokens: 1200, maxTokens: 200000 },
    }));
    const input = Uint8Array.from([...checkpoint, ...tag(900, 2), 2, 0xaa, 0xbb]);
    expect(input.length).toBeLessThan(128);
    const server = Uint8Array.from(ld(3, [...input]));
    const msg = fromBinary(AgentServerMessageSchema, server);
    let committed: Uint8Array | undefined;
    const state: any = { outputTokens: 0, totalTokens: 0 };
    __testInternals.processServerMessage(msg, new Map(), [], () => {}, state, () => {}, () => {}, (bytes: Uint8Array) => { committed = bytes; });
    expect(committed && [...committed]).toEqual([...input]);
    expect(state).toMatchObject({ totalTokens: 1200, cursorContextWindow: 200000 });
  });

  test("buildCursorRequest output and blobs are unchanged", () => {
    let n = 0;
    vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(() => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`);
    const turns = [{
      userText: "inspect file",
      images: [{ mimeType: "image/png", data: Uint8Array.of(0x89, 0x50, 0x4e, 0x47) }],
      steps: [
        { kind: "toolCall", toolCallId: "tc1", toolName: "read", arguments: { path: "src/index.ts", n: 1 }, result: { content: "file contents", isError: false } },
        { kind: "assistantText", text: "I found the issue." },
      ],
    }] as any;
    const payload = buildCursorRequest("gpt-5", "system", "fix it", turns, "conv-1", null, undefined, [
      { mimeType: "image/jpeg", data: Uint8Array.of(0xff, 0xd8) },
    ] as any);
    const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
    // Blob keys are SHA-256 content hashes, so the sorted keys pin every blob's bytes.
    const blobs = [...payload.blobStore].map(([key, value]) => {
      expect(digest(value)).toBe(key);
      return key;
    }).sort();
    expect({ request: digest(payload.requestBytes), blobs }).toEqual(BUILD_CURSOR_REQUEST_DIGESTS);
  });
});
