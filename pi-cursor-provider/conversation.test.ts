import {
  afterEach,
  describe,
  expect,
  test,
} from "vitest";
import { registerSessionLifecycleCleanup } from "./index.ts";
import {
  __testInternals,
  cleanupAllSessionState,
  cleanupSessionState,
  deriveBridgeKey,
  deriveBridgeKeyFromSessionId,
  deriveConversationKey,
  deriveConversationKeyFromSessionId,
  derivePiSessionId,
  buildCursorRequest,
  parseMessages,
  setBridgeFactoryForTests,
  stopProxy,
} from "./proxy.ts";
import { commitConversation } from "./conversation-state.ts";
import { fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  ConversationActionSchema,
  ConversationStateStructureSchema,
  ConversationSummaryArchiveSchema,
  ConversationTurnStructureSchema,
  ConversationStepSchema,
  UserMessageSchema,
} from "./proto/agent_pb.ts";

afterEach(() => {
  stopProxy();
  setBridgeFactoryForTests();
  cleanupAllSessionState();
});
import {
  assistantStep,
  decodeRunRequest,
  msg,
  toolStep,
  turn,
} from "./test-helpers.ts";

// ── Session key derivation ──


describe("deriveBridgeKey", () => {
  test("uses sessionId when provided", () => {
    const msgs = [msg("user", "hello")];
    const a = deriveBridgeKey(msgs, "session-abc");
    const b = deriveBridgeKey(msgs, "session-abc");
    expect(a).toBe(b);
  });

  test("different sessionIds produce different keys", () => {
    const msgs = [msg("user", "hello")];
    const a = deriveBridgeKey(msgs, "session-1");
    const b = deriveBridgeKey(msgs, "session-2");
    expect(a).not.toBe(b);
  });

  test("same sessionId ignores later messages", () => {
    const a = deriveBridgeKey([msg("user", "hello")], "session-1");
    const b = deriveBridgeKey([msg("user", "goodbye")], "session-1");
    expect(a).toBe(b);
  });

  test("falls back to first user message hash without sessionId", () => {
    const msgs1 = [msg("user", "hello")];
    const msgs2 = [
      msg("user", "hello"),
      msg("assistant", "hi"),
      msg("user", "bye"),
    ];
    expect(deriveBridgeKey(msgs1)).toBe(deriveBridgeKey(msgs2));
  });

  test("fallback differs by first user message", () => {
    const a = deriveBridgeKey([msg("user", "hello")]);
    const b = deriveBridgeKey([msg("user", "goodbye")]);
    expect(a).not.toBe(b);
  });
});

describe("deriveConversationKey", () => {
  test("same sessionId → same key regardless of messages", () => {
    const a = deriveConversationKey([msg("user", "hello")], "session-x");
    const b = deriveConversationKey(
      [msg("user", "totally different")],
      "session-x",
    );
    expect(a).toBe(b);
  });

  test("different sessionIds → different keys", () => {
    const a = deriveConversationKey([msg("user", "hello")], "session-1");
    const b = deriveConversationKey([msg("user", "hello")], "session-2");
    expect(a).not.toBe(b);
  });

  test("falls back to first user message hash without sessionId", () => {
    const a = deriveConversationKey([msg("user", "hello")]);
    const b = deriveConversationKey([
      msg("user", "hello"),
      msg("assistant", "hi"),
    ]);
    expect(a).toBe(b);
  });
});

describe("session cleanup", () => {
  function seedSessionState(sessionId: string) {
    const bridgeKey = deriveBridgeKeyFromSessionId(sessionId);
    const convKey = deriveConversationKeyFromSessionId(sessionId);
    const writes: Uint8Array[] = [];
    let ended = 0;
    const heartbeatTimer = setInterval(() => {}, 60_000);
    __testInternals.activeBridges.set(bridgeKey, {
      bridge: {
        get alive() {
          return true;
        },
        write(data: Uint8Array) {
          writes.push(data);
        },
        end() {
          ended++;
        },
        onData() {},
        unref() {},
        onClose() {},
        proc: {} as any,
      } as any,
      heartbeatTimer,
      blobStore: new Map(),
      mcpTools: [],
      pendingExecs: [],
      lastTotalTokens: 0, currentTurn: turn("current"),
    });
    __testInternals.conversationStates.set(convKey, {
      conversationId: "conv",
      checkpoint: null,

      blobStore: new Map(),
    });
    return {
      bridgeKey,
      convKey,
      writes,
      get ended() {
        return ended;
      },
    };
  }

  test("cleanupSessionState removes active bridge and conversation for the session", () => {
    const seeded = seedSessionState("session-a");
    cleanupSessionState("session-a");
    expect(__testInternals.activeBridges.has(seeded.bridgeKey)).toBe(false);
    expect(__testInternals.conversationStates.has(seeded.convKey)).toBe(false);
    expect(seeded.writes.length).toBe(1);
    expect(seeded.ended).toBe(1);
  });

  test("cleanupSessionState does not touch another session", () => {
    const a = seedSessionState("session-a");
    const b = seedSessionState("session-b");
    cleanupSessionState("session-a");
    expect(__testInternals.activeBridges.has(a.bridgeKey)).toBe(false);
    expect(__testInternals.conversationStates.has(a.convKey)).toBe(false);
    expect(__testInternals.activeBridges.has(b.bridgeKey)).toBe(true);
    expect(__testInternals.conversationStates.has(b.convKey)).toBe(true);
  });
});

describe("session cleanup hook wiring", () => {
  test("registerSessionLifecycleCleanup wires switch/fork/tree/shutdown to cleanup current session", async () => {
    const handlers = new Map<string, Function>();
    const pi = {
      on(event: string, handler: Function) {
        handlers.set(event, handler);
      },
    } as any;

    registerSessionLifecycleCleanup(pi);

    const sessionId = "session-hook";
    const bridgeKey = deriveBridgeKeyFromSessionId(sessionId);
    const convKey = deriveConversationKeyFromSessionId(sessionId);
    const heartbeatTimer = setInterval(() => {}, 60_000);
    __testInternals.activeBridges.set(bridgeKey, {
      bridge: {
        get alive() {
          return false;
        },
        write() {},
        end() {},
        onData() {},
        unref() {},
        onClose() {},
        proc: {} as any,
      } as any,
      heartbeatTimer,
      blobStore: new Map(),
      mcpTools: [],
      pendingExecs: [],
      lastTotalTokens: 0, currentTurn: turn("current"),
    });
    __testInternals.conversationStates.set(convKey, {
      conversationId: "conv",
      checkpoint: null,

      blobStore: new Map(),
    });

    const ctx = { sessionManager: { getSessionId: () => sessionId } };
    for (const event of [
      "session_before_switch",
      "session_before_fork",
      "session_before_tree",
      "session_shutdown",
    ]) {
      __testInternals.activeBridges.set(bridgeKey, {
        bridge: {
          get alive() {
            return false;
          },
          write() {},
          end() {},
          onData() {},
          unref() {},
        onClose() {},
          proc: {} as any,
        } as any,
        heartbeatTimer,
        blobStore: new Map(),
        mcpTools: [],
        pendingExecs: [],
        lastTotalTokens: 0, currentTurn: turn("current"),
      });
      __testInternals.conversationStates.set(convKey, {
        conversationId: "conv",
        checkpoint: null,

        blobStore: new Map(),
      });
      await handlers.get(event)?.({}, ctx);
      expect(__testInternals.activeBridges.has(bridgeKey)).toBe(false);
      expect(__testInternals.conversationStates.has(convKey)).toBe(false);
    }
  });
});

describe("derivePiSessionId", () => {
  test("prefers pi_session_id over user", () => {
    expect(derivePiSessionId({ pi_session_id: "a", user: "b" })).toBe("a");
  });

  test("falls back to user", () => {
    expect(derivePiSessionId({ user: "legacy" })).toBe("legacy");
  });

  test("trims whitespace", () => {
    expect(derivePiSessionId({ pi_session_id: "  x  " })).toBe("x");
  });

  test("returns undefined when empty", () => {
    expect(
      derivePiSessionId({ pi_session_id: "   ", user: "" }),
    ).toBeUndefined();
  });
});

// ── Turn reconstruction ──

function resolveBlob(
  data: Uint8Array,
  blobStore?: Map<string, Uint8Array>,
): Uint8Array {
  if (blobStore && data.length === 32) {
    const resolved = blobStore.get(Buffer.from(data).toString("hex"));
    if (resolved) return resolved;
  }
  return data;
}

function decodeTurns(state: any, blobStore?: Map<string, Uint8Array>) {
  return (state.turns as Uint8Array[]).map((turnRef: Uint8Array) => {
    const turnBytes = resolveBlob(turnRef, blobStore);
    const turnStruct = fromBinary(ConversationTurnStructureSchema, turnBytes);
    expect(turnStruct.turn.case).toBe("agentConversationTurn");
    const agentTurn = turnStruct.turn.value as any;
    const userMsg = fromBinary(
      UserMessageSchema,
      resolveBlob(agentTurn.userMessage, blobStore),
    );
    const steps = (agentTurn.steps as Uint8Array[]).map((s: Uint8Array) =>
      fromBinary(ConversationStepSchema, resolveBlob(s, blobStore)),
    );
    return { userMsg, steps };
  });
}

describe("buildCursorRequest — turn reconstruction", () => {
  test("no checkpoint, no turns — empty turns array", () => {
    const payload = buildCursorRequest(
      "gpt-5",
      "system",
      "hello",
      [],
      "conv-1",
      null,
    );
    const req = decodeRunRequest(payload);
    expect(req.conversationState.turns).toHaveLength(0);
    const userAction = req.action.action.value as any;
    expect(userAction.userMessage.text).toBe("hello");
  });

  test("no checkpoint, with assistant-text turns — reconstructs protobuf turns without inline fallback", () => {
    const turns = [
      turn("first question", [assistantStep("first answer")]),
      turn("second question", [assistantStep("second answer")]),
    ];
    const payload = buildCursorRequest(
      "gpt-5",
      "system",
      "third question",
      turns,
      "conv-1",
      null,
    );
    const req = decodeRunRequest(payload);

    const decoded = decodeTurns(req.conversationState, payload.blobStore);
    expect(decoded).toHaveLength(2);

    expect(decoded[0]!.userMsg.text).toBe("first question");
    expect(decoded[0]!.steps).toHaveLength(1);
    expect(decoded[0]!.steps[0]!.message.case).toBe("assistantMessage");
    expect((decoded[0]!.steps[0]!.message.value as any).text).toBe(
      "first answer",
    );

    expect(decoded[1]!.userMsg.text).toBe("second question");
    expect(decoded[1]!.steps[0]!.message.case).toBe("assistantMessage");
    expect((decoded[1]!.steps[0]!.message.value as any).text).toBe(
      "second answer",
    );

    const userAction = req.action.action.value as any;
    expect(userAction.userMessage.text).toBe("third question");
    expect(userAction.userMessage.text).not.toContain("<conversation_history>");
  });

  test("no checkpoint, reconstructs tool-call steps and final assistant text", () => {
    const turns = [
      turn("inspect file", [
        toolStep(
          "tc1",
          "read",
          { path: "src/index.ts" },
          { content: "file contents", isError: false },
        ),
        assistantStep("I found the issue."),
      ]),
    ];
    const payload = buildCursorRequest(
      "gpt-5",
      "system",
      "fix it",
      turns,
      "conv-1",
      null,
    );
    const req = decodeRunRequest(payload);
    const decoded = decodeTurns(req.conversationState, payload.blobStore);

    expect(decoded).toHaveLength(1);
    expect(decoded[0]!.userMsg.text).toBe("inspect file");
    expect(decoded[0]!.steps).toHaveLength(2);

    const toolCallStep = decoded[0]!.steps[0]!;
    const toolCallValue = toolCallStep.message.value as any;
    expect(toolCallStep.message.case).toBe("toolCall");
    expect(toolCallValue.tool.case).toBe("mcpToolCall");
    expect(toolCallValue.tool.value.args?.toolCallId).toBe("tc1");
    expect(toolCallValue.tool.value.args?.toolName).toBe("read");
    expect(toolCallValue.tool.value.result?.result.case).toBe("success");
    expect(toolCallValue.tool.value.result?.result.value.content[0]?.content.case).toBe("text");
    expect(toolCallValue.tool.value.result?.result.value.content[0]?.content.value.text).toBe("file contents");

    const finalAssistantStep = decoded[0]!.steps[1]!;
    expect(finalAssistantStep.message.case).toBe("assistantMessage");
    expect((finalAssistantStep.message.value as any).text).toBe(
      "I found the issue.",
    );

    const userAction = req.action.action.value as any;
    expect(userAction.userMessage.text).toBe("fix it");
  });

  test("no checkpoint, turn with no steps — no reconstructed steps", () => {
    const turns = [turn("hello")];
    const payload = buildCursorRequest(
      "gpt-5",
      "system",
      "follow up",
      turns,
      "conv-1",
      null,
    );
    const req = decodeRunRequest(payload);
    const decoded = decodeTurns(req.conversationState, payload.blobStore);
    expect(decoded).toHaveLength(1);
    expect(decoded[0]!.userMsg.text).toBe("hello");
    expect(decoded[0]!.steps).toHaveLength(0);
  });

  test("with checkpoint — uses checkpoint, ignores turns", () => {
    const priorPayload = buildCursorRequest(
      "gpt-5",
      "system",
      "hello",
      [],
      "conv-1",
      null,
    );
    const priorReq = decodeRunRequest(priorPayload);
    const checkpoint = toBinary(
      ConversationStateStructureSchema,
      priorReq.conversationState,
    );

    const turns = [
      turn("SHOULD NOT APPEAR", [assistantStep("SHOULD NOT APPEAR")]),
    ];
    const payload = buildCursorRequest(
      "gpt-5",
      "system",
      "next",
      turns,
      "conv-1",
      checkpoint,
    );
    const req = decodeRunRequest(payload);

    expect(req.conversationState.turns).toHaveLength(0);
  });

  test("system prompt stored in blobStore", () => {
    const payload = buildCursorRequest(
      "gpt-5",
      "You are helpful",
      "hi",
      [],
      "conv-1",
      null,
    );
    const req = decodeRunRequest(payload);
    expect(req.conversationState.rootPromptMessagesJson).toHaveLength(1);
    const blobId = Buffer.from(
      req.conversationState.rootPromptMessagesJson[0],
    ).toString("hex");
    expect(payload.blobStore.has(blobId)).toBe(true);
    const blobData = JSON.parse(
      new TextDecoder().decode(payload.blobStore.get(blobId)!),
    );
    expect(blobData.role).toBe("system");
    expect(blobData.content).toBe("You are helpful");
  });

  test("each reconstructed turn has a unique messageId", () => {
    const turns = [
      turn("a", [assistantStep("b")]),
      turn("a", [assistantStep("b")]),
    ];
    const payload = buildCursorRequest(
      "gpt-5",
      "system",
      "c",
      turns,
      "conv-1",
      null,
    );
    const req = decodeRunRequest(payload);
    const decoded = decodeTurns(req.conversationState, payload.blobStore);
    expect(decoded[0]!.userMsg.messageId).not.toBe(decoded[1]!.userMsg.messageId);
  });

  test("history and current images are sent inline with their MIME types", () => {
    const historic = { mimeType: "image/png", data: Uint8Array.from([1, 2, 3]) };
    const current = { mimeType: "image/jpeg", data: Uint8Array.from([4, 5]) };
    const payload = buildCursorRequest("gpt-5", "system", "now", [turn("look", [assistantStep("seen")], [historic])], "conv-1", null, undefined, [current]);
    const req = decodeRunRequest(payload);
    const [decoded] = decodeTurns(req.conversationState, payload.blobStore);
    const pick = (images: any[]) => images.map(img => ({ mimeType: img.mimeType, data: [...img.dataOrBlobId.value], case: img.dataOrBlobId.case }));
    expect(pick(decoded!.userMsg.selectedContext!.selectedImages)).toEqual([{ mimeType: "image/png", data: [1, 2, 3], case: "data" }]);
    expect(pick(req.action.action.value.userMessage.selectedContext.selectedImages)).toEqual([{ mimeType: "image/jpeg", data: [4, 5], case: "data" }]);
  });

  test("tool error results reconstruct as MCP errors", () => {
    const payload = buildCursorRequest("gpt-5", "system", "next", [turn("run", [toolStep("tc1", "bash", { cmd: "x" }, { content: "denied", isError: true })])], "conv-1", null);
    const [decoded] = decodeTurns(decodeRunRequest(payload).conversationState, payload.blobStore);
    const mcp = (decoded!.steps[0]!.message.value as any).tool.value;
    expect(mcp.args.toolCallId).toBe("tc1");
    expect(mcp.result.result).toMatchObject({ case: "error", value: { error: "denied" } });
  });
});

describe("commitConversation", () => {
  const fresh = () => ({ conversationId: "c", checkpoint: Uint8Array.from([1]), blobStore: new Map([["a", Uint8Array.from([1])]]), effectiveContextWindow: 100, lastTotalTokens: 10 });

  test("merges blobs and replaces checkpoint and positive token details", () => {
    const stored = fresh();
    commitConversation(stored, { checkpoint: Uint8Array.from([2]), blobStore: new Map([["b", Uint8Array.from([2])]]), contextWindow: 200, totalTokens: 20 });
    expect(stored).toMatchObject({ checkpoint: Uint8Array.from([2]), effectiveContextWindow: 200, lastTotalTokens: 20 });
    expect([...stored.blobStore.keys()]).toEqual(["a", "b"]);
  });

  test("absent checkpoint and non-positive token details keep stored values", () => {
    const stored = fresh();
    commitConversation(stored, { checkpoint: null, blobStore: new Map(), contextWindow: 0, totalTokens: 0 });
    commitConversation(stored, { blobStore: new Map() });
    expect(stored).toMatchObject({ checkpoint: Uint8Array.from([1]), effectiveContextWindow: 100, lastTotalTokens: 10 });
  });
});

// ── REL-06: blob retention measurement (investigation, no eviction) ──

describe("blob retention across archiving and cleanup", () => {
  const IMAGE_BYTES = 16 * 1024;
  const image = { mimeType: "image/png", data: new Uint8Array(IMAGE_BYTES).fill(7) };
  // Turn i: text; every third turn calls a tool with a 1 KiB result; every tenth carries an image.
  const syntheticTurn = (i: number) => turn(
    `question ${i} ${"q".repeat(200)}`,
    [
      ...(i % 3 === 0 ? [toolStep(`tc${i}`, "read", { path: `f${i}` }, { content: "r".repeat(1024), isError: false })] : []),
      assistantStep(`answer ${i} ${"a".repeat(400)}`),
    ],
    i % 10 === 0 ? [image] : [],
  );

  function hasSubarray(haystack: Uint8Array, needle: Uint8Array): boolean {
    return Buffer.from(haystack.buffer, haystack.byteOffset, haystack.byteLength).indexOf(needle) !== -1;
  }

  /** Blob keys whose raw 32-byte IDs are reachable from the roots, without descending into `skip`. */
  function reachable(roots: Uint8Array[], store: Map<string, Uint8Array>, skip = new Set<string>()) {
    const ids = [...store.keys()].map(key => [key, Buffer.from(key, "hex")] as const);
    const seen = new Set<string>();
    const queue = [...roots];
    while (queue.length > 0) {
      const bytes = queue.pop()!;
      for (const [key, raw] of ids) {
        if (seen.has(key) || !hasSubarray(bytes, raw)) continue;
        seen.add(key);
        if (!skip.has(key)) queue.push(store.get(key)!);
      }
    }
    return seen;
  }

  function measure(payload: ReturnType<typeof buildCursorRequest>) {
    const { conversationState, action } = decodeRunRequest(payload);
    const store = payload.blobStore;
    const archives = new Set<string>(conversationState.summaryArchives.map((id: Uint8Array) => Buffer.from(id).toString("hex")));
    const actionBytes = toBinary(ConversationActionSchema, action);
    const stateBytes = toBinary(ConversationStateStructureSchema, conversationState);
    const structural = reachable([stateBytes, actionBytes], store);
    const active = reachable([stateBytes, actionBytes], store, archives);
    const bytesOf = (keys: Iterable<string>) => [...keys].reduce((n, key) => n + store.get(key)!.byteLength, 0);
    const all = [...store.keys()];
    const archivedOnly = [...structural].filter(key => !active.has(key));
    const unreferenced = all.filter(key => !structural.has(key));
    return {
      entries: all.length, bytes: bytesOf(all),
      activeEntries: active.size, activeBytes: bytesOf(active),
      archivedOnlyEntries: archivedOnly.length, archivedOnlyBytes: bytesOf(archivedOnly),
      unreferencedEntries: unreferenced.length, unreferencedBytes: bytesOf(unreferenced),
      turns: conversationState.turns.length, archives: archives.size,
    };
  }

  /** Simulate a checkpoint of `count` turns whose blobs accumulated in the session store. */
  function checkpointScenario(count: number, systemPrompt = "system") {
    const turns = Array.from({ length: count }, (_, i) => syntheticTurn(i + 1));
    const head = buildCursorRequest("gpt-5", systemPrompt, "next", turns.slice(0, 20), "conv", null);
    const tail = buildCursorRequest("gpt-5", systemPrompt, "next", turns.slice(20), "conv", null);
    const headState = decodeRunRequest(head).conversationState;
    const tailState = decodeRunRequest(tail).conversationState;
    const sessionStore = new Map([...head.blobStore, ...tail.blobStore]);
    headState.turns = [...headState.turns, ...tailState.turns];
    const checkpoint = toBinary(ConversationStateStructureSchema, headState);
    return { turns, sessionStore, checkpoint };
  }

  function runScenario() {
    const { turns, sessionStore, checkpoint } = checkpointScenario(30);
    const before = buildCursorRequest("gpt-5", "system", "next", turns.slice(0, 20), "conv", null);
    const archived = buildCursorRequest("gpt-5", "system", "next", turns, "conv", checkpoint, sessionStore);
    const archivedCheckpoint = toBinary(ConversationStateStructureSchema, decodeRunRequest(archived).conversationState);
    const again = buildCursorRequest("gpt-5", "system", "next", turns, "conv", archivedCheckpoint, archived.blobStore);
    const changedPrompt = buildCursorRequest("gpt-5", "system v2", "next", turns, "conv", archivedCheckpoint, archived.blobStore);
    return { checkpoint, sessionStore, archived, metrics: {
      before: measure(before), archived: measure(archived), again: measure(again), changedPrompt: measure(changedPrompt),
    } };
  }

  test("archiving adds a summary blob but retains every archived turn blob", () => {
    const { metrics } = runScenario();
    // Fixture: 30 turns, 10 tool calls (1 KiB results), 3 inline 16 KiB images.
    expect(metrics.before).toEqual({
      entries: 68, bytes: 56_731, activeEntries: 68, activeBytes: 56_731,
      archivedOnlyEntries: 0, archivedOnlyBytes: 0, unreferencedEntries: 0, unreferencedBytes: 0, turns: 20, archives: 0,
    });
    expect(metrics.archived).toEqual({
      entries: 103, bytes: 94_316, activeEntries: 70, activeBytes: 66_000,
      archivedOnlyEntries: 33, archivedOnlyBytes: 28_316, unreferencedEntries: 0, unreferencedBytes: 0, turns: 20, archives: 1,
    });
    // Re-archiving an archived checkpoint is stable; a new system prompt adds two root blobs.
    expect(metrics.again).toEqual(metrics.archived);
    expect(metrics.changedPrompt).toMatchObject({ entries: 105, bytes: 94_394, archivedOnlyEntries: 33, unreferencedEntries: 0 });
    expect(runScenario().metrics).toEqual(metrics); // Repeatable despite random UUIDs.
  });

  test("archived history still reconstructs and archive references the retained turns", () => {
    const { checkpoint, sessionStore, archived } = runScenario();
    const original = fromBinary(ConversationStateStructureSchema, checkpoint);
    const { conversationState } = decodeRunRequest(archived);
    const archive = fromBinary(ConversationSummaryArchiveSchema, resolveBlob(conversationState.summaryArchives[0], archived.blobStore));
    expect(archive.windowTail).toBe(10);
    expect(archive.summarizedMessages.map(id => Buffer.from(id).toString("hex")))
      .toEqual(original.turns.slice(0, 10).map(id => Buffer.from(id).toString("hex")));
    for (const id of archive.summarizedMessages) expect(archived.blobStore.has(Buffer.from(id).toString("hex"))).toBe(true);
    expect(archive.summary).toContain("Turn 1:\nUser: question 1 ");
    expect(archive.summary).toContain("Tool: read");
    expect(archive.summary).not.toContain("question 11 ");
    const recent = decodeTurns(conversationState, archived.blobStore);
    expect(recent.map(t => t.userMsg.text.split(" ").slice(0, 2).join(" "))).toEqual(
      Array.from({ length: 20 }, (_, i) => `question ${i + 11}`),
    );
    expect(recent[9]!.userMsg.selectedContext?.selectedImages).toHaveLength(1);
    // Per-request maps copy references, not blob bytes; only the two root blobs
    // (system prompt, selected context) are re-encoded with equal content.
    const copied = [...sessionStore].filter(([key, value]) => archived.blobStore.get(key) !== value);
    expect(copied).toHaveLength(2);
    for (const [key, value] of copied) expect(archived.blobStore.get(key)).toEqual(value);
  });

  test("a missing old turn blob leaves the checkpoint unarchived and the store unchanged", () => {
    const { turns, sessionStore, checkpoint } = checkpointScenario(30);
    const original = fromBinary(ConversationStateStructureSchema, checkpoint);
    const missingKey = Buffer.from(original.turns[3]!).toString("hex");
    sessionStore.delete(missingKey);
    const payload = buildCursorRequest("gpt-5", "system", "next", turns, "conv", checkpoint, sessionStore);
    const { conversationState } = decodeRunRequest(payload);
    expect(conversationState.turns).toHaveLength(30);
    expect(conversationState.summaryArchives).toHaveLength(0);
    expect(payload.blobStore.has(missingKey)).toBe(false);
    expect([...payload.blobStore.keys()].sort()).toEqual([...sessionStore.keys()].sort());
    expect(sessionStore.has(missingKey)).toBe(false); // Input store is never mutated.
  });

  test("session cleanup releases the retained store", () => {
    const { archived } = runScenario();
    const convKey = deriveConversationKeyFromSessionId("retention");
    const otherKey = deriveConversationKeyFromSessionId("retention-other");
    const stored = { conversationId: "conv", checkpoint: new Uint8Array([1]), blobStore: archived.blobStore };
    __testInternals.conversationStates.set(convKey, stored);
    __testInternals.conversationStates.set(otherKey, { ...stored, blobStore: new Map() });
    cleanupSessionState("retention");
    expect(__testInternals.conversationStates.has(convKey)).toBe(false);
    expect(__testInternals.conversationStates.has(otherKey)).toBe(true);
    cleanupAllSessionState();
    expect(__testInternals.conversationStates.size).toBe(0);
  });
});

// ── Fork via checkpoint discard + reconstruction ──

describe("fork discards checkpoint, reconstruction takes over", () => {
  test("fork scenario — checkpoint discarded, turns reconstructed from messages", () => {
    const turns = [turn("first", [assistantStep("response1")])];
    const payload = buildCursorRequest(
      "gpt-5",
      "system",
      "forked question",
      turns,
      "conv-1",
      null,
    );
    const req = decodeRunRequest(payload);

    const decoded = decodeTurns(req.conversationState, payload.blobStore);
    expect(decoded).toHaveLength(1);
    expect(decoded[0]!.userMsg.text).toBe("first");
    expect((decoded[0]!.steps[0]!.message.value as any).text).toBe("response1");

    const userAction = req.action.action.value as any;
    expect(userAction.userMessage.text).toBe("forked question");
    expect(userAction.userMessage.text).not.toContain("<conversation_history>");
  });

  test("fork to beginning — no turns, no reconstruction", () => {
    const payload = buildCursorRequest(
      "gpt-5",
      "system",
      "start over",
      [],
      "conv-1",
      null,
    );
    const req = decodeRunRequest(payload);
    expect(req.conversationState.turns).toHaveLength(0);
    const userAction = req.action.action.value as any;
    expect(userAction.userMessage.text).toBe("start over");
  });
});

// ── Tool-aware parsing ──

describe("parseMessages — structured tool turns", () => {
  test("preserves tool call, tool result, and final assistant text in a completed turn", () => {
    const parsed = parseMessages([
      { role: "system", content: "system" },
      { role: "user", content: "read file X" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "tc1",
            type: "function",
            function: { name: "read", arguments: '{"path":"X"}' },
          },
        ],
      },
      { role: "tool", content: "file contents here", tool_call_id: "tc1" },
      { role: "assistant", content: "Here is file X..." },
      { role: "user", content: "now do Y" },
    ]);

    expect(parsed.userText).toBe("now do Y");
    expect(parsed.toolResults).toEqual([]);
    expect(parsed.turns).toHaveLength(1);
    expect(parsed.turns[0]).toEqual(
      turn("read file X", [
        toolStep(
          "tc1",
          "read",
          { path: "X" },
          { content: "file contents here", isError: false },
        ),
        assistantStep("Here is file X..."),
      ]),
    );
  });

  test("tool result continuation does not inflate completed turn count", () => {
    const initialMsgs = [
      { role: "system" as const, content: "system" },
      { role: "user" as const, content: "read file X" },
    ];
    const initial = parseMessages(initialMsgs);
    expect(initial.turns).toHaveLength(0);
    expect(initial.userText).toBe("read file X");

    const toolResultMsgs = [
      { role: "system" as const, content: "system" },
      { role: "user" as const, content: "read file X" },
      {
        role: "assistant" as const,
        content: null,
        tool_calls: [
          {
            id: "tc1",
            type: "function" as const,
            function: { name: "read", arguments: '{"path":"X"}' },
          },
        ],
      },
      {
        role: "tool" as const,
        content: "file contents here",
        tool_call_id: "tc1",
      },
    ];
    const toolResult = parseMessages(toolResultMsgs);

    expect(toolResult.turns).toHaveLength(0);
    expect(toolResult.userText).toBe("read file X");
    expect(toolResult.toolResults).toEqual([
      { toolCallId: "tc1", content: "file contents here" },
    ]);

    const nextMsgs = [
      { role: "system" as const, content: "system" },
      { role: "user" as const, content: "read file X" },
      { role: "assistant" as const, content: "Here is file X..." },
      { role: "user" as const, content: "now do Y" },
    ];
    const next = parseMessages(nextMsgs);
    expect(next.turns.length).toBe(1);
  });

  test("multi-turn tool continuation keeps completed-history count stable", () => {
    const initialMsgs = [
      { role: "system" as const, content: "sys" },
      { role: "user" as const, content: "u1" },
      { role: "assistant" as const, content: "a1" },
      { role: "user" as const, content: "u2" },
      { role: "assistant" as const, content: "a2" },
      { role: "user" as const, content: "u3" },
    ];
    const initial = parseMessages(initialMsgs);
    expect(initial.turns.length).toBe(2);

    const toolResultMsgs = [
      ...initialMsgs.slice(0, -1),
      { role: "user" as const, content: "u3" },
      {
        role: "assistant" as const,
        content: null,
        tool_calls: [
          {
            id: "t1",
            type: "function" as const,
            function: { name: "bash", arguments: "{}" },
          },
        ],
      },
      { role: "tool" as const, content: "output", tool_call_id: "t1" },
    ];
    const toolResult = parseMessages(toolResultMsgs);
    expect(toolResult.turns.length).toBe(2);
    expect(toolResult.toolResults).toEqual([
      { toolCallId: "t1", content: "output" },
    ]);

    const nextMsgs = [
      { role: "system" as const, content: "sys" },
      { role: "user" as const, content: "u1" },
      { role: "assistant" as const, content: "a1" },
      { role: "user" as const, content: "u2" },
      { role: "assistant" as const, content: "a2" },
      { role: "user" as const, content: "u3" },
      { role: "assistant" as const, content: "a3 with tool results" },
      { role: "user" as const, content: "u4" },
    ];
    const next = parseMessages(nextMsgs);
    expect(next.turns.length).toBe(3);
  });

  test("mixed resolved and unresolved tool calls stay in the in-flight turn", () => {
    const parsed = parseMessages([
      { role: "system" as const, content: "sys" },
      { role: "user" as const, content: "review it" },
      {
        role: "assistant" as const,
        content: "starting review",
        tool_calls: [
          {
            id: "t1",
            type: "function" as const,
            function: { name: "read", arguments: '{"path":"package.json"}' },
          },
        ],
      },
      { role: "tool" as const, content: "pkg", tool_call_id: "t1" },
      {
        role: "assistant" as const,
        content: "continuing review",
        tool_calls: [
          {
            id: "t2",
            type: "function" as const,
            function: { name: "read", arguments: '{"path":"README.md"}' },
          },
        ],
      },
    ]);

    expect(parsed.turns).toHaveLength(0);
    expect(parsed.userText).toBe("review it");
    expect(parsed.toolResults).toEqual([{ toolCallId: "t1", content: "pkg" }]);
  });
});
