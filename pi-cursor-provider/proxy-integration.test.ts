import {
  afterEach,
  describe,
  expect,
  test,
} from "vitest";
import { EventEmitter } from "node:events";
import { request as httpRequest } from "node:http";
import {
  __testInternals,
  cleanupAllSessionState,
  deriveBridgeKeyFromSessionId,
  deriveConversationKeyFromSessionId,
  buildCursorRequest,
  setBridgeFactoryForTests,
  startProxy,
  stopProxy,
  writeSSEStreamForTests,
} from "./proxy.ts";
import { create, toBinary } from "@bufbuild/protobuf";
import { AgentServerMessageSchema, ConversationStateStructureSchema } from "./proto/agent_pb.ts";

afterEach(() => {
  stopProxy();
  setBridgeFactoryForTests();
  cleanupAllSessionState();
});
import {
  FakeBridge,
  assistantStep,
  decodeRunRequest,
  makeCheckpointMessage,
  makeMcpExecMessage,
  makeSetBlobMessage,
  makeTextDeltaMessage,
  postChatCompletion,
  toolStep,
  turn,
} from "./test-helpers.ts";

describe("proxy integration — session handling", () => {
  for (const stream of [true, false]) {
    test.each(["empty", "header", "payload", "text", "end"])(`Connect EOF %s (stream=${stream})`, async kind => {
      let runs = 0;
      setBridgeFactoryForTests(options => new FakeBridge(options, (message, fake) => {
        if (message.message.case !== "runRequest") return;
        runs++;
        if (kind === "text") fake.emitServerMessage(makeTextDeltaMessage("visible-once"));
        if (kind === "header") fake.emitChunk(Buffer.from([2, 0]));
        if (kind === "payload") fake.emitChunk(Buffer.from([2, 0, 0, 0, 2, 123]));
        if (kind === "end") fake.emitChunk(Buffer.from([2, 0, 0, 0, 0]));
        fake.close(0);
      }));
      const port = await startProxy(async () => "synthetic");
      const { body, statusCode } = await postChatCompletion(port, {
        model: "default", stream, messages: [{ role: "user", content: "synthetic" }],
      });
      expect(runs).toBe(1);
      expect(statusCode).toBe(stream || kind === "end" ? 200 : 502);
      expect(body.match(/"finish_reason":"stop"/g) ?? []).toHaveLength(kind === "end" ? 1 : 0);
      if (kind !== "end") expect(body).toContain("premature_eof");
      if (stream && kind === "text") expect(body.match(/visible-once/g)).toHaveLength(1);
      if (stream) expect(body.match(/\[DONE\]/g)).toHaveLength(1);
    });

    test.each([401, 429, 503, 200])(`chat HTTP %i (stream=${stream})`, async (status) => {
      setBridgeFactoryForTests(options => new FakeBridge(options, (message, fake) => {
        if (message.message.case !== "runRequest") return;
        fake.status = status;
        if (status === 200) fake.emitEndStream();
        else if (status !== 429) fake.emitChunk(Buffer.from('{"error":"private-body"}'));
        fake.close(0);
      }));
      const port = await startProxy(async () => "synthetic");
      const response = await postChatCompletion(port, {
        model: "default", stream, messages: [{ role: "user", content: "synthetic" }],
      });
      expect(response.statusCode).toBe(stream || status === 200 ? 200 : 502);
      expect(response.body).not.toContain("private-body");
      if (status === 200) expect(response.body).toContain('"finish_reason":"stop"');
      else {
        expect(response.body).toContain(`HTTP ${status}`);
        expect(response.body).not.toContain('"finish_reason":"stop"');
      }
    });
  }

  test("non-streaming client disconnect cancels the owned bridge once", async () => {
    const { getProxyAuthToken } = await import("./proxy.ts");
    let bridge: FakeBridge | undefined;
    let abort: (() => void) | undefined;
    setBridgeFactoryForTests(options => {
      bridge = new FakeBridge(options, message => {
        if (message.message.case === "runRequest") setTimeout(() => abort?.(), 0);
      });
      return bridge as any;
    });
    const port = await startProxy(async () => "synthetic");
    await new Promise<void>(resolve => {
      const req = httpRequest({
        hostname: "127.0.0.1", port, path: "/v1/chat/completions", method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${getProxyAuthToken()}` },
      });
      abort = () => req.destroy();
      req.on("error", () => {});
      req.on("close", () => resolve());
      req.end(JSON.stringify({ model: "default", stream: false, messages: [{ role: "user", content: "synthetic" }] }));
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    const cancels = bridge!.clientMessages.filter((m: any) => m.message.case === "conversationAction");
    expect(cancels).toHaveLength(1);
    expect(bridge!.alive).toBe(false);
    expect(__testInternals.sessionBridges.size).toBe(0);
  });

  test("a new request kills a still-running bridge for the session and warns once", async () => {
    const bridges: FakeBridge[] = [];
    setBridgeFactoryForTests(options => {
      const index = bridges.length;
      const bridge = new FakeBridge(options, (message, fake) => {
        if (message.message.case !== "runRequest" || index === 0) return; // First attempt hangs.
        fake.emitServerMessage(makeTextDeltaMessage("second answer"));
        fake.emitEndStream();
        fake.close(0);
      });
      bridges.push(bridge);
      return bridge as any;
    });
    const port = await startProxy(async () => "synthetic");
    const body = (content: string) => ({ model: "default", stream: true, pi_session_id: "stale-session", messages: [{ role: "user", content }] });
    const first = postChatCompletion(port, body("first"));
    while (bridges.length === 0) await new Promise(resolve => setTimeout(resolve, 1));
    const second = await postChatCompletion(port, body("second"));
    expect(bridges).toHaveLength(2);
    expect(bridges[0]!.alive).toBe(false);
    expect(second.body.match(/previous request for this session was still running/g)).toHaveLength(1);
    expect(second.body).toContain("second answer");
    expect((await first).body).not.toContain("second answer");
    expect(__testInternals.sessionBridges.size).toBe(0);
  });

  // REL-07: the child of a finished streamed turn can still be closing when the
  // next request arrives. Buffered responses are sent only after close, so they
  // never leave this window.
  test("a completed turn whose bridge has not closed yet is replaced without a warning", async () => {
    const bridges: FakeBridge[] = [];
    setBridgeFactoryForTests(options => {
      const index = bridges.length;
      const bridge = new FakeBridge(options, (message, fake) => {
        if (message.message.case !== "runRequest") return;
        fake.emitServerMessage(makeTextDeltaMessage(index === 0 ? "first answer" : "second answer"));
        fake.emitServerMessage(create(AgentServerMessageSchema, {
          message: { case: "conversationCheckpointUpdate", value: create(ConversationStateStructureSchema, { agentType: `turn-${index}` }) },
        }));
        fake.emitEndStream();
        if (index > 0) fake.close(0);
      });
      // The first child keeps running after stdin closes, until it is killed.
      if (index === 0) bridge.end = () => {};
      bridges.push(bridge);
      return bridge as any;
    });
    const port = await startProxy(async () => "synthetic");
    const body = (content: string) => ({ model: "default", stream: true, pi_session_id: "finished-session", messages: [{ role: "user", content }] });
    const first = await postChatCompletion(port, body("first"));
    expect(first.body).toContain("first answer");
    expect(bridges[0]!.alive).toBe(true);
    const second = await postChatCompletion(port, body("second"));
    expect(second.body).toContain("second answer");
    expect(second.body).not.toContain("still running");
    expect(bridges[0]!.alive).toBe(false);
    // The finished turn's checkpoint is what the next request replays.
    const run = bridges[1]!.clientMessages.find((m: any) => m.message.case === "runRequest");
    expect(run.message.value.conversationState?.agentType).toBe("turn-0");
  });

  test("a new user message cancels a paused tool turn without a stale warning", async () => {
    const bridges: FakeBridge[] = [];
    setBridgeFactoryForTests(options => {
      const index = bridges.length;
      const bridge = new FakeBridge(options, (message, fake) => {
        if (message.message.case !== "runRequest") return;
        if (index === 0) {
          fake.emitServerMessage(makeMcpExecMessage("tc1", "read", { path: "README.md" }));
          return;
        }
        fake.emitServerMessage(makeTextDeltaMessage("fresh answer"));
        fake.emitEndStream();
        fake.close(0);
      });
      bridges.push(bridge);
      return bridge as any;
    });
    const port = await startProxy(async () => "synthetic");
    const body = (content: string) => ({ model: "default", stream: true, pi_session_id: "paused-session", messages: [{ role: "user", content }] });
    const first = await postChatCompletion(port, body("use a tool"));
    expect(first.body).toContain('"finish_reason":"tool_calls"');
    expect(__testInternals.activeBridges.size).toBe(1);
    const second = await postChatCompletion(port, body("never mind"));
    const cancels = bridges[0]!.clientMessages.filter((m: any) => m.message.case === "conversationAction");
    expect(cancels).toHaveLength(1);
    expect(bridges[0]!.alive).toBe(false);
    expect(second.body).toContain("fresh answer");
    expect(second.body).not.toContain("still running");
    expect(__testInternals.activeBridges.size).toBe(0);
  });

  test.each([
    { stream: true, failure: false },
    { stream: false, failure: false },
    { stream: true, failure: true },
  ])("tool-call continuation reuses the live bridge without replay (stream=$stream, failure=$failure)", async ({ stream, failure }) => {
    const runRequests: any[] = [];
    const execClientMessages: any[] = [];
    const bridges: FakeBridge[] = [];

    setBridgeFactoryForTests((options) => {
      const bridge = new FakeBridge(options, (clientMessage, fake) => {
        if (clientMessage.message.case === "runRequest") {
          runRequests.push(clientMessage.message.value);
          fake.emitServerMessage(
            makeMcpExecMessage("tc1", "read", { path: "README.md" }),
          );
          return;
        }

        if (clientMessage.message.case === "execClientMessage") {
          execClientMessages.push(clientMessage.message.value);
          setTimeout(() => {
            if (failure) {
              fake.emitEndStream({ error: { code: "unavailable", message: "post-tool outage" } });
              fake.close(1);
              return;
            }
            fake.emitServerMessage(makeTextDeltaMessage("I found the issue."));
            fake.emitServerMessage(makeCheckpointMessage());
            fake.emitEndStream();
            fake.close(0);
          }, 0);
        }
      });
      bridges.push(bridge);
      return bridge;
    });

    const sessionId = "session-tool";
    const bridgeKey = deriveBridgeKeyFromSessionId(sessionId);
    const convKey = deriveConversationKeyFromSessionId(sessionId);
    const port = await startProxy(async () => "test-token");

    const first = await postChatCompletion(port, {
      model: "gpt-5",
      pi_session_id: sessionId,
      messages: [{ role: "user", content: "inspect file" }],
      tools: [{ type: "function", function: { name: "read" } }],
    });

    expect(first.statusCode).toBe(200);
    expect(first.body).toContain('"finish_reason":"tool_calls"');
    expect(first.body).toContain('"id":"tc1"');
    expect(first.body).not.toContain("premature_eof");
    expect(first.body.match(/\[DONE\]/g)).toHaveLength(1);
    expect(bridges).toHaveLength(1);
    expect(runRequests).toHaveLength(1);
    expect(__testInternals.activeBridges.has(bridgeKey)).toBe(true);

    const second = await postChatCompletion(port, {
      model: "gpt-5",
      stream,
      pi_session_id: sessionId,
      messages: [
        { role: "user", content: "inspect file" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "tc1",
              type: "function",
              function: { name: "read", arguments: '{"path":"README.md"}' },
            },
          ],
        },
        { role: "tool", content: "README contents", tool_call_id: "tc1" },
      ],
    });

    expect(second.statusCode).toBe(200);
    if (failure) {
      expect(second.body).toContain("post-tool outage");
    } else if (stream) {
      expect(second.body).toContain("I found the issue.");
      expect(second.body).toContain("[DONE]");
    } else {
      expect(JSON.parse(second.body)).toMatchObject({
        object: "chat.completion",
        choices: [{ message: { content: "I found the issue." }, finish_reason: "stop" }],
      });
    }
    expect(runRequests).toHaveLength(1);
    expect(execClientMessages).toHaveLength(1);
    expect(execClientMessages[0].execId).toBe("exec-1");
    expect(execClientMessages[0].id).toBe(1);
    expect(execClientMessages[0].message.case).toBe("mcpResult");
    expect(execClientMessages[0].message.value.result.case).toBe("success");
    const success = execClientMessages[0].message.value.result.value;
    expect(success.isError).toBe(false);
    expect(success.content.map((item: any) => [item.content.case, item.content.value.text]))
      .toEqual([["text", "README contents"]]);
    expect(__testInternals.activeBridges.has(bridgeKey)).toBe(false);

    const stored = __testInternals.conversationStates.get(convKey);
    if (!failure) expect(stored?.checkpoint).toBeTruthy();
  });

  test("partial tool-result batches stay in-flight until all pending tool results arrive", async () => {
    const execClientMessages: any[] = [];
    const sessionId = "session-partial-tools";
    const bridgeKey = deriveBridgeKeyFromSessionId(sessionId);
    const convKey = deriveConversationKeyFromSessionId(sessionId);

    __testInternals.conversationStates.set(convKey, {
      conversationId: "conv-partial-tools",
      checkpoint: null,

      blobStore: new Map(),
    });

    const bridge = new FakeBridge(
      { accessToken: "test-token", rpcPath: "/agent.v1.AgentService/Run" },
      (clientMessage, fake) => {
        if (clientMessage.message.case === "execClientMessage") {
          execClientMessages.push(clientMessage.message.value);
          if (execClientMessages.length === 2) {
            setTimeout(() => {
              fake.emitServerMessage(makeTextDeltaMessage("final review"));
              fake.emitServerMessage(makeCheckpointMessage());
              fake.emitEndStream();
              fake.close(0);
            }, 0);
          }
        }
      },
    );

    __testInternals.activeBridges.set(bridgeKey, {
      bridge: bridge as any,
      heartbeatTimer: setInterval(() => {}, 60_000),
      blobStore: new Map(),
      mcpTools: [],
      pendingExecs: [
        {
          execId: "exec-1",
          execMsgId: 1,
          toolCallId: "tc1",
          toolName: "read",
          decodedArgs: '{"path":"package.json"}',
        },
        {
          execId: "exec-2",
          execMsgId: 2,
          toolCallId: "tc2",
          toolName: "read",
          decodedArgs: '{"path":"README.md"}',
        },
      ],
      lastTotalTokens: 0, currentTurn: turn("review it", [
        assistantStep("starting review"),
        toolStep("tc1", "read", { path: "package.json" }),
        assistantStep("continuing review"),
        toolStep("tc2", "read", { path: "README.md" }),
      ]),
    });

    const port = await startProxy(async () => "test-token");

    const partial = await postChatCompletion(port, {
      model: "gpt-5",
      pi_session_id: sessionId,
      messages: [
        { role: "user", content: "review it" },
        {
          role: "assistant",
          content: "starting review",
          tool_calls: [
            {
              id: "tc1",
              type: "function",
              function: { name: "read", arguments: '{"path":"package.json"}' },
            },
          ],
        },
        { role: "tool", content: "pkg", tool_call_id: "tc1" },
        {
          role: "assistant",
          content: "continuing review",
          tool_calls: [
            {
              id: "tc2",
              type: "function",
              function: { name: "read", arguments: '{"path":"README.md"}' },
            },
          ],
        },
      ],
    });

    expect(partial.statusCode).toBe(200);
    expect(partial.body).toContain('"finish_reason":"tool_calls"');
    expect(partial.body).toContain('"id":"tc2"');
    expect(partial.body).not.toContain('"id":"tc1"');
    expect(execClientMessages).toHaveLength(0);
    expect(__testInternals.activeBridges.has(bridgeKey)).toBe(true);
    const partialBridge = __testInternals.activeBridges.get(bridgeKey);
    const partialT1 = partialBridge?.currentTurn.steps.find(
      (step) => step.kind === "toolCall" && step.toolCallId === "tc1",
    );
    expect(
      partialT1 && partialT1.kind === "toolCall"
        ? partialT1.result?.content
        : undefined,
    ).toBe("pkg");

    const complete = await postChatCompletion(port, {
      model: "gpt-5",
      pi_session_id: sessionId,
      messages: [
        { role: "user", content: "review it" },
        {
          role: "assistant",
          content: "starting review",
          tool_calls: [
            {
              id: "tc1",
              type: "function",
              function: { name: "read", arguments: '{"path":"package.json"}' },
            },
          ],
        },
        { role: "tool", content: "pkg", tool_call_id: "tc1" },
        {
          role: "assistant",
          content: "continuing review",
          tool_calls: [
            {
              id: "tc2",
              type: "function",
              function: { name: "read", arguments: '{"path":"README.md"}' },
            },
          ],
        },
        { role: "tool", content: "readme", tool_call_id: "tc2" },
      ],
    });

    expect(complete.statusCode).toBe(200);
    expect(complete.body).toContain("final review");
    expect(execClientMessages).toHaveLength(2);
    expect(execClientMessages.map((m) => m.execId)).toEqual([
      "exec-1",
      "exec-2",
    ]);
    expect(
      execClientMessages.every(
        (m) =>
          m.message.case === "mcpResult" &&
          m.message.value.result.case === "success",
      ),
    ).toBe(true);
    expect(__testInternals.activeBridges.has(bridgeKey)).toBe(false);

    const stored = __testInternals.conversationStates.get(convKey);
    expect(stored?.checkpoint).toBeTruthy();
  });

  test("tool-call pause closes the SSE without cancelling the live bridge", async () => {
    let cancelCount = 0;
    const sessionId = "session-tool-pause-close";
    const convKey = deriveConversationKeyFromSessionId(sessionId);
    const bridgeKey = deriveBridgeKeyFromSessionId(sessionId);
    const currentTurn = turn("inspect file");

    __testInternals.conversationStates.set(convKey, {
      conversationId: "conv-tool-pause-close",
      checkpoint: null,

      blobStore: new Map(),
    });

    const bridge = new FakeBridge(
      { accessToken: "test-token", rpcPath: "/agent.v1.AgentService/Run" },
      (clientMessage, fake) => {
        if (clientMessage.message.case === "conversationAction") {
          expect(clientMessage.message.value.action.case).toBe("cancelAction");
          cancelCount += 1;
          fake.close(0);
        }
      },
    );

    const req = new EventEmitter() as any;
    const res = new EventEmitter() as any;
    res.headersSent = false;
    res.writeHead = () => {
      res.headersSent = true;
      return res;
    };
    res.write = () => true;
    res.end = () => {
      res.headersSent = true;
      queueMicrotask(() => res.emit("close"));
      return res;
    };

    const heartbeatTimer = setInterval(() => {}, 60_000);
    writeSSEStreamForTests({
      bridge: bridge as any,
      heartbeatTimer,
      modelId: "gpt-5",
      bridgeKey,
      convKey,
      completedTurns: [],
      currentTurn,
      req,
      res,
    });

    bridge.emitServerMessage(
      makeMcpExecMessage("tc1", "read", { path: "README.md" }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(cancelCount).toBe(0);
    expect(__testInternals.activeBridges.has(bridgeKey)).toBe(true);
  });

  test("stream cancellation sends cancelAction and persists the latest checkpoint and blob store immediately", async () => {
    let cancelCount = 0;
    const sessionId = "session-cancel";
    const convKey = deriveConversationKeyFromSessionId(sessionId);
    const bridgeKey = deriveBridgeKeyFromSessionId(sessionId);
    const currentTurn = turn("interrupt me");
    const blobId = new Uint8Array([1, 2, 3, 4]);
    const blobKey = Buffer.from(blobId).toString("hex");
    const blobData = new TextEncoder().encode("blob payload");

    __testInternals.conversationStates.set(convKey, {
      conversationId: "conv-cancel",
      checkpoint: null,

      blobStore: new Map(),
    });

    const bridge = new FakeBridge(
      { accessToken: "test-token", rpcPath: "/agent.v1.AgentService/Run" },
      (clientMessage, fake) => {
        if (clientMessage.message.case === "conversationAction") {
          expect(clientMessage.message.value.action.case).toBe("cancelAction");
          cancelCount += 1;
          fake.close(0);
        }
      },
    );

    const req = new EventEmitter() as any;
    const res = new EventEmitter() as any;
    res.headersSent = false;
    res.writeHead = () => {
      res.headersSent = true;
      return res;
    };
    res.write = () => {
      queueMicrotask(() => res.emit("close"));
      return true;
    };
    res.end = () => {
      res.headersSent = true;
      return res;
    };

    const heartbeatTimer = setInterval(() => {}, 60_000);
    writeSSEStreamForTests({
      bridge: bridge as any,
      heartbeatTimer,
      modelId: "gpt-5",
      bridgeKey,
      convKey,
      completedTurns: [],
      currentTurn,
      req,
      res,
    });

    bridge.emitServerMessage(makeTextDeltaMessage("partial output"));
    bridge.emitServerMessage(makeSetBlobMessage(blobId, blobData));
    bridge.emitServerMessage(makeCheckpointMessage());
    await new Promise((resolve) => setTimeout(resolve, 0));

    const stored = __testInternals.conversationStates.get(convKey);
    expect(cancelCount).toBe(1);
    expect(stored).toBeDefined();
    expect(stored?.checkpoint).toBeTruthy();

    expect(Array.from(stored?.blobStore.get(blobKey) ?? [])).toEqual(
      Array.from(blobData),
    );
    expect(__testInternals.activeBridges.has(bridgeKey)).toBe(false);
  });

  test("interrupt after a checkpoint reuses the stored checkpoint on the next request", async () => {
    const sessionId = "session-interrupt-after-checkpoint";
    const convKey = deriveConversationKeyFromSessionId(sessionId);
    const bridgeKey = deriveBridgeKeyFromSessionId(sessionId);
    const currentTurn = turn("interrupt me");

    __testInternals.conversationStates.set(convKey, {
      conversationId: "conv-interrupt-after-checkpoint",
      checkpoint: null,

      blobStore: new Map(),
    });

    const interruptedBridge = new FakeBridge(
      { accessToken: "test-token", rpcPath: "/agent.v1.AgentService/Run" },
      (clientMessage, fake) => {
        if (clientMessage.message.case === "conversationAction") {
          fake.close(0);
        }
      },
    );

    const req = new EventEmitter() as any;
    const res = new EventEmitter() as any;
    res.headersSent = false;
    res.writeHead = () => {
      res.headersSent = true;
      return res;
    };
    res.write = () => {
      queueMicrotask(() => res.emit("close"));
      return true;
    };
    res.end = () => {
      res.headersSent = true;
      return res;
    };

    writeSSEStreamForTests({
      bridge: interruptedBridge as any,
      heartbeatTimer: setInterval(() => {}, 60_000),
      modelId: "gpt-5",
      bridgeKey,
      convKey,
      completedTurns: [],
      currentTurn,
      req,
      res,
    });

    interruptedBridge.emitServerMessage(makeTextDeltaMessage("partial output"));
    interruptedBridge.emitServerMessage(makeCheckpointMessage());
    await new Promise((resolve) => setTimeout(resolve, 0));

    const storedCheckpoint =
      __testInternals.conversationStates.get(convKey)?.checkpoint;
    expect(storedCheckpoint).toBeTruthy();

    const runRequests: any[] = [];
    setBridgeFactoryForTests(
      (options) =>
        new FakeBridge(options, (clientMessage, fake) => {
          if (clientMessage.message.case === "runRequest") {
            runRequests.push(clientMessage.message.value);
            fake.emitEndStream();
            fake.close(0);
          }
        }),
    );

    const port = await startProxy(async () => "test-token");
    const response = await postChatCompletion(port, {
      model: "gpt-5",
      pi_session_id: sessionId,
      messages: [
        { role: "system", content: "system" },
        { role: "user", content: "interrupt me" },
        { role: "user", content: "continue" },
      ],
    });

    expect(response.statusCode).toBe(200);
    expect(runRequests).toHaveLength(1);
    expect(
      toBinary(
        ConversationStateStructureSchema,
        runRequests[0].conversationState,
      ),
    ).toEqual(storedCheckpoint);
    expect(runRequests[0].conversationId).toBe(
      "conv-interrupt-after-checkpoint",
    );
  });

  test("interrupt after checkpoint reuses it even when pi includes partial assistant text in resumed history", async () => {
    const sessionId = "session-interrupt-partial-assistant";
    const convKey = deriveConversationKeyFromSessionId(sessionId);
    const bridgeKey = deriveBridgeKeyFromSessionId(sessionId);
    const currentTurn = turn("ask something");

    __testInternals.conversationStates.set(convKey, {
      conversationId: "conv-partial-assistant",
      checkpoint: null,

      blobStore: new Map(),
    });

    const interruptedBridge = new FakeBridge(
      { accessToken: "test-token", rpcPath: "/agent.v1.AgentService/Run" },
      (clientMessage, fake) => {
        if (clientMessage.message.case === "conversationAction") {
          fake.close(0);
        }
      },
    );

    const req = new EventEmitter() as any;
    const res = new EventEmitter() as any;
    res.headersSent = false;
    res.writeHead = () => {
      res.headersSent = true;
      return res;
    };
    res.write = () => {
      queueMicrotask(() => res.emit("close"));
      return true;
    };
    res.end = () => {
      res.headersSent = true;
      return res;
    };

    writeSSEStreamForTests({
      bridge: interruptedBridge as any,
      heartbeatTimer: setInterval(() => {}, 60_000),
      modelId: "gpt-5",
      bridgeKey,
      convKey,
      completedTurns: [],
      currentTurn,
      req,
      res,
    });

    interruptedBridge.emitServerMessage(
      makeTextDeltaMessage("partial response text"),
    );
    interruptedBridge.emitServerMessage(makeCheckpointMessage());
    await new Promise((resolve) => setTimeout(resolve, 0));

    const storedCheckpoint =
      __testInternals.conversationStates.get(convKey)?.checkpoint;
    expect(storedCheckpoint).toBeTruthy();

    const runRequests: any[] = [];
    setBridgeFactoryForTests(
      (options) =>
        new FakeBridge(options, (clientMessage, fake) => {
          if (clientMessage.message.case === "runRequest") {
            runRequests.push(clientMessage.message.value);
            fake.emitEndStream();
            fake.close(0);
          }
        }),
    );

    // Pi includes the partial assistant text in the resumed message history
    const port = await startProxy(async () => "test-token");
    const response = await postChatCompletion(port, {
      model: "gpt-5",
      pi_session_id: sessionId,
      messages: [
        { role: "system", content: "system" },
        { role: "user", content: "ask something" },
        { role: "assistant", content: "partial response text" },
        { role: "user", content: "continue" },
      ],
    });

    expect(response.statusCode).toBe(200);
    expect(runRequests).toHaveLength(1);
    // Checkpoint should be REUSED despite the partial assistant text in the incoming history
    expect(
      toBinary(
        ConversationStateStructureSchema,
        runRequests[0].conversationState,
      ),
    ).toEqual(storedCheckpoint);
    expect(runRequests[0].conversationId).toBe("conv-partial-assistant");
  });

  test("interrupt before any new checkpoint reuses the prior checkpoint (session continues)", async () => {
    const sessionId = "session-interrupt-before-checkpoint";
    const convKey = deriveConversationKeyFromSessionId(sessionId);
    const bridgeKey = deriveBridgeKeyFromSessionId(sessionId);
    const priorTurns = [turn("earlier", [assistantStep("done")])];
    const priorPayload = buildCursorRequest(
      "gpt-5",
      "system",
      "next",
      priorTurns,
      "conv-old",
      null,
    );
    const priorCheckpoint = toBinary(
      ConversationStateStructureSchema,
      decodeRunRequest(priorPayload).conversationState,
    );

    __testInternals.conversationStates.set(convKey, {
      conversationId: "conv-old",
      checkpoint: priorCheckpoint,
      blobStore: new Map(priorPayload.blobStore),
    });

    const interruptedBridge = new FakeBridge(
      { accessToken: "test-token", rpcPath: "/agent.v1.AgentService/Run" },
      (clientMessage, fake) => {
        if (clientMessage.message.case === "conversationAction") {
          fake.close(0);
        }
      },
    );

    const req = new EventEmitter() as any;
    const res = new EventEmitter() as any;
    res.headersSent = false;
    res.writeHead = () => {
      res.headersSent = true;
      return res;
    };
    res.write = () => {
      queueMicrotask(() => res.emit("close"));
      return true;
    };
    res.end = () => {
      res.headersSent = true;
      return res;
    };

    writeSSEStreamForTests({
      bridge: interruptedBridge as any,
      heartbeatTimer: setInterval(() => {}, 60_000),
      modelId: "gpt-5",
      bridgeKey,
      convKey,
      completedTurns: priorTurns,
      currentTurn: turn("interrupt me"),
      req,
      res,
    });

    interruptedBridge.emitServerMessage(makeTextDeltaMessage("partial output"));
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Prior checkpoint survives — no discard logic
    expect(__testInternals.conversationStates.get(convKey)?.checkpoint).toEqual(
      priorCheckpoint,
    );

    const runRequests: any[] = [];
    setBridgeFactoryForTests(
      (options) =>
        new FakeBridge(options, (clientMessage, fake) => {
          if (clientMessage.message.case === "runRequest") {
            runRequests.push(clientMessage.message.value);
            fake.emitEndStream();
            fake.close(0);
          }
        }),
    );

    const port = await startProxy(async () => "test-token");
    const response = await postChatCompletion(port, {
      model: "gpt-5",
      pi_session_id: sessionId,
      messages: [
        { role: "system", content: "system" },
        { role: "user", content: "earlier" },
        { role: "assistant", content: "done" },
        { role: "user", content: "interrupt me" },
        { role: "user", content: "continue" },
      ],
    });

    expect(response.statusCode).toBe(200);
    expect(runRequests).toHaveLength(1);
    expect(runRequests[0].conversationId).toBe("conv-old");
    // Prior checkpoint reused — session continues on Cursor side
    expect(
      toBinary(
        ConversationStateStructureSchema,
        runRequests[0].conversationState,
      ),
    ).toEqual(priorCheckpoint);
    expect(runRequests[0].action.action.value.userMessage.text).toBe(
      "continue",
    );
  });

  test("same-depth branch with different assistant text reuses checkpoint (pi lifecycle hooks handle real forks)", async () => {
    // When only assistant steps differ on the last turn, the checkpoint is kept.
    // Actual branch navigation in pi fires session_before_tree/session_before_fork
    // which cleans up state before the next request arrives.
    const runRequests: any[] = [];

    setBridgeFactoryForTests(
      (options) =>
        new FakeBridge(options, (clientMessage, fake) => {
          if (clientMessage.message.case === "runRequest") {
            runRequests.push(clientMessage.message.value);
            fake.emitEndStream();
            fake.close(0);
          }
        }),
    );

    const sessionId = "session-branch";
    const convKey = deriveConversationKeyFromSessionId(sessionId);
    const storedTurns = [turn("first", [assistantStep("branch-a")])];
    const priorPayload = buildCursorRequest(
      "gpt-5",
      "system",
      "next",
      storedTurns,
      "conv-branch",
      null,
    );
    const priorRequest = decodeRunRequest(priorPayload);
    __testInternals.conversationStates.set(convKey, {
      conversationId: "conv-branch",
      checkpoint: toBinary(
        ConversationStateStructureSchema,
        priorRequest.conversationState,
      ),

      blobStore: new Map(),
    });

    const storedCheckpoint =
      __testInternals.conversationStates.get(convKey)?.checkpoint;

    const port = await startProxy(async () => "test-token");
    const response = await postChatCompletion(port, {
      model: "gpt-5",
      pi_session_id: sessionId,
      messages: [
        { role: "system", content: "system" },
        { role: "user", content: "first" },
        { role: "assistant", content: "branch-b" },
        { role: "user", content: "next" },
      ],
    });

    expect(response.statusCode).toBe(200);
    expect(runRequests).toHaveLength(1);
    // Checkpoint reused — conversationState comes from the stored checkpoint
    expect(
      toBinary(
        ConversationStateStructureSchema,
        runRequests[0].conversationState,
      ),
    ).toEqual(storedCheckpoint);
  });
});

// REF-05: the same upstream behavior through both response modes, reduced to a
// comparable outcome. Each response must terminate exactly once.
describe("paired response matrix", () => {
  type Outcome = { ok: boolean; code?: string; text: string; finish: string | null; toolCalls: string[] };

  function outcome(stream: boolean, statusCode: number, body: string): Outcome {
    if (!stream) {
      const parsed = JSON.parse(body); // A single JSON document: terminated once.
      if (parsed.error) return { ok: false, code: parsed.error.code, text: "", finish: null, toolCalls: [] };
      expect(statusCode).toBe(200);
      const choice = parsed.choices[0];
      return {
        ok: true, text: choice.message.content ?? "", finish: choice.finish_reason,
        toolCalls: (choice.message.tool_calls ?? []).map((c: any) => c.function.name),
      };
    }
    expect(statusCode).toBe(200);
    expect(body.match(/data: \[DONE\]/g)).toHaveLength(1);
    expect(body.trimEnd().endsWith("data: [DONE]")).toBe(true);
    const events = body.split("\n\n").filter(e => e.startsWith("data: {")).map(e => JSON.parse(e.slice(6)));
    const error = events.find(e => e.error)?.error;
    const finishes = events.flatMap(e => e.choices ?? []).map((c: any) => c.finish_reason).filter(Boolean);
    expect(finishes.length).toBeLessThanOrEqual(1);
    return {
      ok: !error, ...(error && { code: error.code }),
      text: events.flatMap(e => e.choices ?? []).map((c: any) => c.delta?.content ?? "").join(""),
      finish: finishes[0] ?? null,
      toolCalls: events.flatMap(e => e.choices ?? []).flatMap((c: any) => c.delta?.tool_calls ?? []).map((t: any) => t.function.name),
    };
  }

  type Scenario = (fake: FakeBridge, attempt: number) => void;
  const SCENARIOS: Record<string, Scenario> = {
    success: fake => {
      fake.emitServerMessage(makeTextDeltaMessage("hello"));
      fake.emitServerMessage(makeCheckpointMessage());
      fake.emitEndStream();
      fake.close(0);
    },
    "upstream error": fake => {
      fake.emitEndStream({ error: { code: "permission_denied", message: "synthetic denial" } });
      fake.close(0);
    },
    "bridge crash": fake => fake.close(1),
    "early EOF": fake => fake.close(0),
    "end frame then non-zero exit": fake => {
      fake.emitServerMessage(makeTextDeltaMessage("hello"));
      fake.emitEndStream();
      fake.close(1);
    },
  };

  async function run(stream: boolean, scenario: Scenario) {
    let attempts = 0;
    const bridges: FakeBridge[] = [];
    setBridgeFactoryForTests(options => {
      const bridge = new FakeBridge(options, (message, fake) => {
        if (message.message.case === "runRequest") scenario(fake, attempts++);
      });
      bridges.push(bridge);
      return bridge as any;
    });
    const port = await startProxy(async () => "synthetic");
    const response = await postChatCompletion(port, {
      model: "default", stream, messages: [{ role: "user", content: "synthetic" }],
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(bridges.every(b => !b.alive)).toBe(true);
    expect(__testInternals.sessionBridges.size).toBe(0);
    expect(__testInternals.activeBridges.size).toBe(0);
    return { attempts, ...outcome(stream, response.statusCode, response.body) };
  }

  test.each(Object.keys(SCENARIOS))("%s: both modes agree", async name => {
    const streamed = await run(true, SCENARIOS[name]!);
    stopProxy();
    const buffered = await run(false, SCENARIOS[name]!);
    expect([streamed.attempts, buffered.attempts]).toEqual([1, 1]);
    const comparable = ({ ok, code, text }: Outcome) => ({ ok, code, text });
    expect(comparable(buffered)).toEqual(comparable(streamed));
    if (streamed.ok) expect([streamed.finish, buffered.finish]).toEqual(["stop", "stop"]);
  });

  test("expected failure codes per scenario", async () => {
    const codes: Record<string, string | undefined> = {};
    for (const name of Object.keys(SCENARIOS)) {
      codes[name] = (await run(true, SCENARIOS[name]!)).code;
      stopProxy();
    }
    expect(codes).toEqual({
      success: undefined,
      "upstream error": "permission_denied",
      "bridge crash": "bridge_terminated",
      "early EOF": "premature_eof",
      "end frame then non-zero exit": undefined,
    });
  });

  test("tool request: streaming pauses with a tool call, buffered rejects it and completes", async () => {
    const scenario: Scenario = fake => fake.emitServerMessage(makeMcpExecMessage("tc1", "read", { path: "README.md" }));
    // Streaming: the response ends with the tool call and the bridge stays paused for the result.
    setBridgeFactoryForTests(options => new FakeBridge(options, (message, fake) => {
      if (message.message.case === "runRequest") scenario(fake, 0);
    }) as any);
    const port = await startProxy(async () => "synthetic");
    const streamed = await postChatCompletion(port, {
      model: "default", stream: true, pi_session_id: "matrix-tool", messages: [{ role: "user", content: "synthetic" }],
    });
    expect(outcome(true, streamed.statusCode, streamed.body)).toEqual({
      ok: true, text: "", finish: "tool_calls", toolCalls: ["read"],
    });
    expect(__testInternals.activeBridges.size).toBe(1);
    stopProxy();

    // Buffered: the tool call is rejected and Cursor finishes the turn.
    const buffered = await run(false, (fake) => {
      fake.emitServerMessage(makeMcpExecMessage("tc1", "read", { path: "README.md" }));
      queueMicrotask(() => {
        // The proxy has attached and rejected the call before Cursor finishes the turn.
        const replies = fake.clientMessages.filter((m: any) => m.message.case === "execClientMessage");
        expect(replies.map((m: any) => m.message.value.message.value.result.case)).toEqual(["error"]);
        fake.emitServerMessage(makeTextDeltaMessage("done"));
        fake.emitEndStream();
        fake.close(0);
      });
    });
    expect(buffered).toMatchObject({ attempts: 1, ok: true, text: "done", finish: "stop", toolCalls: [] });
  });

  test("retryable upstream error: streaming retries before output, buffered fails without retry", async () => {
    const scenario: Scenario = (fake, attempt) => {
      if (attempt === 0) {
        fake.emitEndStream({ error: { code: "unavailable", message: "synthetic outage" } });
        fake.close(0);
      } else SCENARIOS.success!(fake, attempt);
    };
    const streamed = await run(true, scenario);
    stopProxy();
    const buffered = await run(false, scenario);
    expect(streamed).toMatchObject({ attempts: 2, ok: true, text: "hello" });
    expect(buffered).toMatchObject({ attempts: 1, ok: false, code: "unavailable" });
  });

  for (const stream of [true, false]) {
    test(`client disconnect cancels the bridge once (stream=${stream})`, async () => {
      const { getProxyAuthToken } = await import("./proxy.ts");
      let bridge: FakeBridge | undefined;
      let abort: (() => void) | undefined;
      setBridgeFactoryForTests(options => {
        bridge = new FakeBridge(options, message => {
          if (message.message.case === "runRequest") setTimeout(() => abort?.(), 0);
        });
        return bridge as any;
      });
      const port = await startProxy(async () => "synthetic");
      await new Promise<void>(resolve => {
        const req = httpRequest({
          hostname: "127.0.0.1", port, path: "/v1/chat/completions", method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${getProxyAuthToken()}` },
        }, res => { res.resume(); });
        abort = () => req.destroy();
        req.on("error", () => {});
        req.on("close", () => resolve());
        req.end(JSON.stringify({ model: "default", stream, messages: [{ role: "user", content: "synthetic" }] }));
      });
      await new Promise(resolve => setTimeout(resolve, 20));
      const cancels = bridge!.clientMessages.filter((m: any) => m.message.case === "conversationAction");
      expect(cancels).toHaveLength(1);
      expect(bridge!.alive).toBe(false);
      expect(__testInternals.sessionBridges.size).toBe(0);
    });
  }
});

describe("proxy hang fixes", () => {
  test("non-streaming: exec requests are rejected immediately so the bridge closes and the response resolves", async () => {
    const execClientMessages: any[] = [];

    setBridgeFactoryForTests(
      (options) =>
        new FakeBridge(options, (clientMessage, fake) => {
          if (clientMessage.message.case === "runRequest") {
            fake.emitServerMessage(
              makeMcpExecMessage("tc1", "read", { path: "README.md" }),
            );
            return;
          }
          if (clientMessage.message.case === "execClientMessage") {
            execClientMessages.push(clientMessage.message.value);
            fake.emitServerMessage(makeTextDeltaMessage("done"));
            fake.emitServerMessage(makeCheckpointMessage());
            fake.emitEndStream();
            fake.close(0);
          }
        }),
    );

    const port = await startProxy(async () => "test-token");
    const response = await postChatCompletion(port, {
      model: "gpt-5",
      stream: false,
      messages: [{ role: "user", content: "hello" }],
    });

    expect(response.statusCode).toBe(200);
    const parsed = JSON.parse(response.body);
    expect(parsed.choices[0].message.content).toContain("done");

    expect(execClientMessages).toHaveLength(1);
    expect([execClientMessages[0].id, execClientMessages[0].execId]).toEqual([1, "exec-1"]);
    expect(execClientMessages[0].message.case).toBe("mcpResult");
    expect(execClientMessages[0].message.value.result.case).toBe("error");
    expect(execClientMessages[0].message.value.result.value.error)
      .toBe("Tool calls not supported in non-streaming mode");
  });

  test("proxy server is unreffed so it does not prevent process exit after a response", async () => {
    setBridgeFactoryForTests(
      (options) =>
        new FakeBridge(options, (clientMessage, fake) => {
          if (clientMessage.message.case === "runRequest") {
            fake.emitServerMessage(makeTextDeltaMessage("hi"));
            fake.emitServerMessage(makeCheckpointMessage());
            fake.emitEndStream();
            fake.close(0);
          }
        }),
    );

    const port = await startProxy(async () => "test-token");
    const response = await postChatCompletion(port, {
      model: "gpt-5",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(response.statusCode).toBe(200);

    // Verify the server is still reachable (didn't crash due to unref)
    // and a follow-up request also completes cleanly.
    const followUp = await postChatCompletion(port, {
      model: "gpt-5",
      messages: [{ role: "user", content: "hi again" }],
    });
    expect(followUp.statusCode).toBe(200);
  });
});

describe("process exit safety (pi -p)", () => {
  test("streaming response sends Connection: close so the client socket is not kept alive", async () => {
    setBridgeFactoryForTests((options) => {
      const bridge = new FakeBridge(options, (_msg, fake) => {
        setTimeout(() => {
          fake.emitServerMessage(makeTextDeltaMessage("hello"));
          fake.emitServerMessage(makeCheckpointMessage());
          fake.emitEndStream();
          fake.close(0);
        }, 0);
      });
      return bridge;
    });

    const port = await startProxy(async () => "test-token");

    const { getProxyAuthToken } = await import("./proxy.ts");
    const result = await new Promise<{
      connectionHeader: string | undefined;
      socketDestroyed: boolean;
    }>((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: "127.0.0.1",
          port,
          path: "/v1/chat/completions",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${getProxyAuthToken()}`,
          },
        },
        (res) => {
          const connectionHeader = res.headers["connection"] as
            | string
            | undefined;
          res.setEncoding("utf8");
          res.on("data", () => {});
          res.on("end", () => {
            setImmediate(() => {
              resolve({
                connectionHeader,
                socketDestroyed: res.socket?.destroyed ?? true,
              });
            });
          });
          res.on("error", reject);
        },
      );
      req.on("error", reject);
      req.end(
        JSON.stringify({
          model: "gpt-5",
          messages: [{ role: "user", content: "hello" }],
        }),
      );
    });

    expect(result.connectionHeader).toBe("close");
    expect(result.socketDestroyed).toBe(true);
  });
});
