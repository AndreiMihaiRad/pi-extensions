// Pure Cursor conversation construction (turns, blobs, archiving) plus the
// single commit point for session state. HTTP and bridge policy stay in proxy.ts.
import { create, fromBinary, fromJson, type JsonValue, toBinary } from "@bufbuild/protobuf";
import { type Value, ValueSchema } from "@bufbuild/protobuf/wkt";
import { createHash } from "node:crypto";
import {
  AgentClientMessageSchema,
  AgentConversationTurnStructureSchema,
  AgentRunRequestSchema,
  AssistantMessageSchema,
  ConversationActionSchema,
  type ConversationStateStructure,
  ConversationStateStructureSchema,
  ConversationStepSchema,
  ConversationSummaryArchiveSchema,
  ConversationTurnStructureSchema,
  McpArgsSchema,
  McpSuccessSchema,
  McpTextContentSchema,
  McpToolCallSchema,
  type McpToolDefinition,
  McpToolErrorSchema,
  McpToolResultContentItemSchema,
  McpToolResultSchema,
  ModelDetailsSchema,
  SelectedContextSchema,
  SelectedImageSchema,
  ToolCallSchema,
  type UserMessage,
  UserMessageActionSchema,
  UserMessageSchema,
} from "./proto/agent_pb.js";

export type ConversationLog = (event: string, data?: Record<string, unknown>) => void;

export interface ParsedToolResult {
  content: string;
  isError: boolean;
}

export interface ParsedAssistantTextStep {
  kind: "assistantText";
  text: string;
}

export interface ParsedToolCallStep {
  kind: "toolCall";
  toolCallId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  result?: ParsedToolResult;
}

export type ParsedTurnStep = ParsedAssistantTextStep | ParsedToolCallStep;

export interface ParsedImage {
  mimeType: string;
  data: Uint8Array;
}

export interface ParsedTurn {
  userText: string;
  images: ParsedImage[];
  steps: ParsedTurnStep[];
}

export interface CursorRequestPayload {
  requestBytes: Uint8Array;
  blobStore: Map<string, Uint8Array>;
  mcpTools: McpToolDefinition[];
}


// Tool arguments come from JSON.parse, so fromJson succeeds; the string fallback
// only guards values JSON cannot represent.
function encodeMcpArgValue(value: unknown): Value {
  try {
    return fromJson(ValueSchema, value as JsonValue);
  } catch {
    return create(ValueSchema, { kind: { case: "stringValue", value: String(value) } });
  }
}

function encodeMcpArgsMap(
  args: Record<string, unknown>,
): Record<string, Value> {
  const encoded: Record<string, Value> = {};
  for (const [key, value] of Object.entries(args))
    encoded[key] = encodeMcpArgValue(value);
  return encoded;
}

// Raw ConversationStateStructure wire format for the two fields this blob uses:
// field 1 (repeated bytes) rootPromptMessagesJson refs and field 22 (string),
// named client_name in the original schema and agent_type in cursor-agent
// 2026.12.10. blobId.length < 128 (SHA256 = 32 bytes).
function buildSelectedContextBlob(
  rootPromptBlobIds: Uint8Array[],
  clientName: string,
): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const blobId of rootPromptBlobIds) {
    parts.push(new Uint8Array([0x0a, blobId.length, ...blobId]));
  }
  const clientBytes = new TextEncoder().encode(clientName);
  parts.push(new Uint8Array([0xb2, 0x01, clientBytes.length, ...clientBytes]));
  const total = parts.reduce((n, p) => n + p.length, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    result.set(p, offset);
    offset += p.length;
  }
  return result;
}

function storeAsBlob(
  data: Uint8Array,
  blobStore: Map<string, Uint8Array>,
): Uint8Array {
  const id = new Uint8Array(createHash("sha256").update(data).digest());
  blobStore.set(Buffer.from(id).toString("hex"), data);
  return id;
}

function buildSelectedImages(
  images: ParsedImage[],
): ReturnType<typeof create<typeof SelectedImageSchema>>[] {
  return images.map((img) =>
    create(SelectedImageSchema, {
      uuid: crypto.randomUUID(),
      path: "",
      mimeType: img.mimeType,
      dataOrBlobId: { case: "data", value: img.data },
    }),
  );
}

function createUserMessage(
  text: string,
  selectedContextBlob: Uint8Array,
  images?: ParsedImage[],
): UserMessage {
  const messageId = crypto.randomUUID();
  return create(UserMessageSchema, {
    text,
    messageId,
    selectedContext: create(SelectedContextSchema, {
      selectedImages: images?.length ? buildSelectedImages(images) : [],
    }),
    mode: 1,
    // Field 10, formerly selected_context_blob; field 17, formerly correlation_id.
    // Values and wire tags are unchanged by the schema refresh (RPC-03).
    conversationStateBlobId: selectedContextBlob,
    threadId: messageId,
  });
}

function buildTurnStepBytes(step: ParsedTurnStep): Uint8Array {
  if (step.kind === "assistantText") {
    return toBinary(
      ConversationStepSchema,
      create(ConversationStepSchema, {
        message: {
          case: "assistantMessage",
          value: create(AssistantMessageSchema, { text: step.text }),
        },
      }),
    );
  }

  const toolName = step.toolName || "tool";
  const mcpToolCall = create(McpToolCallSchema, {
    args: create(McpArgsSchema, {
      name: toolName,
      args: encodeMcpArgsMap(step.arguments),
      toolCallId: step.toolCallId,
      providerIdentifier: "pi",
      toolName,
    }),
    ...(step.result && {
      result: create(McpToolResultSchema, {
        result: step.result.isError
          ? {
              case: "error",
              value: create(McpToolErrorSchema, { error: step.result.content }),
            }
          : {
              case: "success",
              value: create(McpSuccessSchema, {
                content: [
                  create(McpToolResultContentItemSchema, {
                    content: {
                      case: "text",
                      value: create(McpTextContentSchema, {
                        text: step.result.content,
                      }),
                    },
                  }),
                ],
                isError: false,
              }),
            },
      }),
    }),
  });

  return toBinary(
    ConversationStepSchema,
    create(ConversationStepSchema, {
      message: {
        case: "toolCall",
        value: create(ToolCallSchema, {
          tool: {
            case: "mcpToolCall",
            value: mcpToolCall,
          },
        }),
      },
    }),
  );
}

// Number of most-recent turns to keep as raw blobs; older turns are folded
// into a ConversationSummaryArchive blob with inline text.  Keeping only the
// tail as raw blobs caps the number of blob fetches the server needs per
// request to O(THRESHOLD) instead of O(conversation_length), which is the
// primary driver of compaction slowness for long sessions.
const TURN_ARCHIVE_THRESHOLD =
  parseInt(process.env.PI_CURSOR_TURN_ARCHIVE_THRESHOLD ?? "") || 20;

/**
 * Renders parsed turns (already-decoded OpenAI messages) as plain text for
 * use as the `summary` field of a ConversationSummaryArchive.  Tool results
 * are truncated so the archive blob stays small.
 */
function buildTurnsTranscript(turns: ParsedTurn[]): string {
  const parts: string[] = [
    `[Earlier conversation — ${turns.length} turn(s)]\n`,
  ];
  for (const [i, turn] of turns.entries()) {
    parts.push(`Turn ${i + 1}:`);
    if (turn.userText) parts.push(`User: ${turn.userText.slice(0, 1000)}`);
    for (const step of turn.steps) {
      if (step.kind === "assistantText") {
        if (step.text) parts.push(`Assistant: ${step.text.slice(0, 800)}`);
      } else if (step.kind === "toolCall") {
        const argsStr = JSON.stringify(step.arguments).slice(0, 300);
        parts.push(`Tool: ${step.toolName}(${argsStr})`);
        if (step.result?.content) {
          parts.push(`Result: ${step.result.content.slice(0, 400)}`);
        }
      }
    }
    parts.push("");
  }
  return parts.join("\n");
}

/**
 * Extracts a human-readable transcript of a single turn from the blob store.
 * Returns null if required blobs are missing (turn is left as a raw blob).
 */
function extractTextFromTurnBlob(
  turnBlobId: Uint8Array,
  blobStore: Map<string, Uint8Array>,
): string | null {
  try {
    const turnData = blobStore.get(Buffer.from(turnBlobId).toString("hex"));
    if (!turnData) return null;

    const turnStructure = fromBinary(ConversationTurnStructureSchema, turnData);
    if (turnStructure.turn.case !== "agentConversationTurn") return null;

    const agentTurn = turnStructure.turn.value;
    const lines: string[] = [];

    const userMsgData = blobStore.get(
      Buffer.from(agentTurn.userMessage).toString("hex"),
    );
    if (userMsgData) {
      const userMsg = fromBinary(UserMessageSchema, userMsgData);
      if (userMsg.text) lines.push(`User: ${userMsg.text.slice(0, 1000)}`);
    } else {
      return null; // can't represent this turn without its user message
    }

    for (const stepBlobId of agentTurn.steps) {
      const stepData = blobStore.get(
        Buffer.from(stepBlobId).toString("hex"),
      );
      if (!stepData) continue;
      const step = fromBinary(ConversationStepSchema, stepData);
      if (step.message.case === "assistantMessage") {
        const text = step.message.value.text;
        if (text) lines.push(`Assistant: ${text.slice(0, 800)}`);
      } else if (step.message.case === "toolCall") {
        const tc = step.message.value;
        if (tc.tool.case === "mcpToolCall") {
          const mcp = tc.tool.value;
          const name = mcp.args?.name ?? "tool";
          lines.push(`Tool: ${name}`);
          if (mcp.result?.result.case === "success") {
            const content = mcp.result.result.value.content
              .map((c) =>
                c.content.case === "text" ? c.content.value.text : "",
              )
              .join("")
              .slice(0, 400);
            if (content) lines.push(`Result: ${content}`);
          }
        }
      }
    }
    return lines.join("\n") || null;
  } catch {
    return null;
  }
}

export function buildCursorRequest(
  log: ConversationLog,
  modelId: string,
  systemPrompt: string,
  userText: string,
  turns: ParsedTurn[],
  conversationId: string,
  checkpoint: Uint8Array | null,
  existingBlobStore?: Map<string, Uint8Array>,
  userImages?: ParsedImage[],
): CursorRequestPayload {
  log("cursor_request.build.start", {
    modelId,
    systemPrompt,
    userText,
    turns,
    conversationId,
    checkpoint,
    existingBlobStore,
  });
  const blobStore = new Map<string, Uint8Array>(existingBlobStore ?? []);

  const systemBytes = new TextEncoder().encode(
    JSON.stringify({ role: "system", content: systemPrompt }),
  );
  const systemBlobId = storeAsBlob(systemBytes, blobStore);
  const selectedCtxBlob = storeAsBlob(
    buildSelectedContextBlob([systemBlobId], "pi"),
    blobStore,
  );

  let conversationState: ConversationStateStructure;
  if (checkpoint) {
    conversationState = fromBinary(
      ConversationStateStructureSchema,
      checkpoint,
    );
    // Archive old turns from the checkpoint when the tail is too long.
    // Each raw turn blob requires ~3 getBlobArgs round-trips from the server;
    // replacing old turns with a single ConversationSummaryArchive blob (inline
    // text) cuts that to 1 fetch for all archived history.
    if (conversationState.turns.length > TURN_ARCHIVE_THRESHOLD) {
      const oldTurnIds = conversationState.turns.slice(
        0,
        conversationState.turns.length - TURN_ARCHIVE_THRESHOLD,
      );
      const recentTurnIds = conversationState.turns.slice(
        -TURN_ARCHIVE_THRESHOLD,
      );

      const archiveLines: string[] = [
        `[Earlier conversation \u2014 ${oldTurnIds.length} turn(s)]\n`,
      ];
      let archivedCount = 0;
      for (const [i, oldTurnId] of oldTurnIds.entries()) {
        const text = extractTextFromTurnBlob(oldTurnId, blobStore);
        if (text === null) continue; // blob missing — leave turn as-is
        archiveLines.push(`Turn ${i + 1}:\n${text}`);
        archiveLines.push("");
        archivedCount++;
      }

      // Only replace turns with archive if we could represent all of them;
      // a partial archive would silently drop context the server needs.
      if (archivedCount === oldTurnIds.length) {
        const archive = create(ConversationSummaryArchiveSchema, {
          summarizedMessages: oldTurnIds,
          summary: archiveLines.join("\n"),
          windowTail: oldTurnIds.length,
          summaryMessage: new Uint8Array(0),
        });
        const archiveBlobId = storeAsBlob(
          toBinary(ConversationSummaryArchiveSchema, archive),
          blobStore,
        );
        conversationState.turns = recentTurnIds;
        conversationState.summaryArchives = [
          ...conversationState.summaryArchives,
          archiveBlobId,
        ];
        log("cursor_request.turns_archived", {
          archivedCount,
          remaining: recentTurnIds.length,
          totalArchives: conversationState.summaryArchives.length,
        });
      }
    }
  } else {
    // When rebuilding from scratch (no checkpoint), archive old parsed turns
    // directly — we have their text, no blob parsing needed.
    const olderTurns =
      turns.length > TURN_ARCHIVE_THRESHOLD
        ? turns.slice(0, turns.length - TURN_ARCHIVE_THRESHOLD)
        : [];
    const recentTurns =
      turns.length > TURN_ARCHIVE_THRESHOLD
        ? turns.slice(-TURN_ARCHIVE_THRESHOLD)
        : turns;

    const summaryArchives: Uint8Array[] = [];
    if (olderTurns.length > 0) {
      const archive = create(ConversationSummaryArchiveSchema, {
        summarizedMessages: [], // no blob IDs yet — turns haven't been stored
        summary: buildTurnsTranscript(olderTurns),
        windowTail: olderTurns.length,
        summaryMessage: new Uint8Array(0),
      });
      summaryArchives.push(
        storeAsBlob(
          toBinary(ConversationSummaryArchiveSchema, archive),
          blobStore,
        ),
      );
      log("cursor_request.turns_archived_from_scratch", {
        archivedCount: olderTurns.length,
        remaining: recentTurns.length,
      });
    }

    const turnBlobIds: Uint8Array[] = [];
    for (const turn of recentTurns) {
      const userMsg = createUserMessage(
        turn.userText,
        selectedCtxBlob,
        turn.images,
      );
      const userMsgBlobId = storeAsBlob(
        toBinary(UserMessageSchema, userMsg),
        blobStore,
      );
      const stepBlobIds = turn.steps.map((s) =>
        storeAsBlob(buildTurnStepBytes(s), blobStore),
      );

      const agentTurn = create(AgentConversationTurnStructureSchema, {
        userMessage: userMsgBlobId,
        steps: stepBlobIds,
        requestId: crypto.randomUUID(),
      });
      const turnStructure = create(ConversationTurnStructureSchema, {
        turn: { case: "agentConversationTurn", value: agentTurn },
      });
      turnBlobIds.push(
        storeAsBlob(
          toBinary(ConversationTurnStructureSchema, turnStructure),
          blobStore,
        ),
      );
    }

    conversationState = create(ConversationStateStructureSchema, {
      rootPromptMessagesJson: [systemBlobId],
      turns: turnBlobIds,
      todos: [],
      pendingToolCalls: [],
      previousWorkspaceUris: [],
      mode: 1,
      fileStates: {},
      fileStatesV2: {},
      summaryArchives,
      turnTimings: [],
      subagentStates: {},
      selfSummaryCount: 0,
      readPaths: [],
      // Field 22, formerly client_name (RPC-03); the value is unchanged.
      agentType: "pi",
    });
  }

  const userMessage = createUserMessage(userText, selectedCtxBlob, userImages);
  const action = create(ConversationActionSchema, {
    action: {
      case: "userMessageAction",
      value: create(UserMessageActionSchema, { userMessage }),
    },
  });
  const modelDetails = create(ModelDetailsSchema, {
    modelId,
    displayModelId: modelId,
    displayName: modelId,
  });
  const runRequest = create(AgentRunRequestSchema, {
    conversationState,
    action,
    modelDetails,
    conversationId,
  });
  const clientMessage = create(AgentClientMessageSchema, {
    message: { case: "runRequest", value: runRequest },
  });

  const payload = {
    requestBytes: toBinary(AgentClientMessageSchema, clientMessage),
    blobStore,
    mcpTools: [],
  };
  log("cursor_request.build.end", payload);
  return payload;
}

export interface StoredConversation {
  conversationId: string;
  checkpoint: Uint8Array | null;
  blobStore: Map<string, Uint8Array>;
  /**
   * Cursor's actual context window for this conversation, populated from
   * ConversationTokenDetails.maxTokens in checkpoint updates.  Used to correct
   * our static inferContextWindow() estimate when Cursor enforces a tighter cap.
   */
  effectiveContextWindow?: number;
  /**
   * Last known usedTokens from Cursor's ConversationTokenDetails.  Persisted
   * so that tool-call continuations (which create a fresh StreamState) can
   * report meaningful usage even if the checkpoint hasn't arrived yet in the
   * new stream segment.
   */
  lastTotalTokens?: number;
  /** Cached for transparent retry when a bridge dies mid-request. */
  systemPrompt?: string;
}

export interface ConversationCommit {
  blobStore: Map<string, Uint8Array>;
  /** Omitted or null keeps the stored checkpoint. */
  checkpoint?: Uint8Array | null;
  /** Non-positive values keep the stored estimate. */
  contextWindow?: number;
  totalTokens?: number;
}

/** The only writer of checkpoint, blob and token progress into session state. */
export function commitConversation(stored: StoredConversation, update: ConversationCommit): void {
  if (update.checkpoint) stored.checkpoint = update.checkpoint;
  for (const [key, value] of update.blobStore) stored.blobStore.set(key, value);
  if (update.contextWindow && update.contextWindow > 0) stored.effectiveContextWindow = update.contextWindow;
  if (update.totalTokens && update.totalTokens > 0) stored.lastTotalTokens = update.totalTokens;
}
