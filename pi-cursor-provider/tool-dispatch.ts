/**
 * Cursor exec protocol: decodes exec requests, sends typed replies and builds
 * MCP tool definitions and results. The HTTP pause, resume and reject decision
 * stays with the caller, which receives MCP tool calls through `onMcpExec`.
 */
import { create, fromJson, type JsonValue, toBinary, toJson } from "@bufbuild/protobuf";
import { type Value, ValueSchema } from "@bufbuild/protobuf/wkt";
import { frameConnectMessage } from "./connect-frames.js";
import {
  AgentClientMessageSchema,
  BackgroundShellSpawnResultSchema,
  DeleteRejectedSchema,
  DeleteResultSchema,
  type ExecClientMessage,
  ExecClientMessageSchema,
  type ExecServerMessage,
  ExecServerMessageSchema,
  FetchErrorSchema,
  FetchResultSchema,
  GrepErrorSchema,
  GrepResultSchema,
  LsRejectedSchema,
  LsResultSchema,
  McpErrorSchema,
  McpResultSchema,
  McpSuccessSchema,
  McpTextContentSchema,
  type McpToolDefinition,
  McpToolDefinitionSchema,
  McpToolResultContentItemSchema,
  ReadRejectedSchema,
  ReadResultSchema,
  RequestContextResultSchema,
  RequestContextSchema,
  RequestContextSuccessSchema,
  ShellRejectedSchema,
  ShellResultSchema,
  ShellStreamSchema,
  WriteRejectedSchema,
  WriteResultSchema,
  WriteShellStdinErrorSchema,
  WriteShellStdinResultSchema,
} from "./proto/agent_pb.js";

export type ExecLog = (event: string, data?: Record<string, unknown>) => void;

/** An MCP tool call waiting for Pi's result. */
export interface PendingExec {
  execId: string;
  execMsgId: number;
  toolCallId: string;
  toolName: string;
  decodedArgs: string;
}

/** What `handleExecMessage` needs from the stream that received the request. */
export interface ExecDispatch {
  mcpTools: McpToolDefinition[];
  sendFrame: (data: Uint8Array) => void;
  onMcpExec: (exec: PendingExec) => void;
  log: ExecLog;
}

/** The parts of an OpenAI function tool that Cursor needs. */
export interface ToolDefinitionInput {
  type?: "function";
  function: { name: string; description?: string; parameters?: Record<string, unknown> };
}

/** Translates OpenAI function tools into the MCP definitions Cursor offers the model. */
export function buildMcpToolDefinitions(tools: readonly ToolDefinitionInput[]): McpToolDefinition[] {
  return tools.map((t) => {
    const fn = t.function;
    const jsonSchema: JsonValue =
      fn.parameters && typeof fn.parameters === "object"
        ? (fn.parameters as JsonValue)
        : { type: "object", properties: {}, required: [] };
    // Typed as google.protobuf.Value since RPC-03; same bytes as the former
    // pre-serialized `bytes` field.
    const inputSchema = fromJson(ValueSchema, jsonSchema);
    return create(McpToolDefinitionSchema, {
      name: fn.name,
      description: fn.description || "",
      providerIdentifier: "pi",
      toolName: fn.name,
      inputSchema,
    });
  });
}

// McpArgs.args values are google.protobuf.Value messages, decoded with the message.
function decodeMcpArgsMap(
  args: Record<string, Value>,
): Record<string, unknown> {
  const decoded: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args))
    decoded[key] = toJson(ValueSchema, value);
  return decoded;
}

/**
 * Answers one exec request from Cursor. MCP tool calls go to `onMcpExec`; the
 * caller decides whether to pause the HTTP response or reject them. Every other
 * request is answered here with its generated result type, or logged when no
 * reply is known.
 */
export function handleExecMessage(
  execMsg: ExecServerMessage,
  { mcpTools, sendFrame, onMcpExec, log }: ExecDispatch,
): void {
  const request = execMsg.message;
  const REJECT_REASON =
    "Tool not available in this environment. Use the MCP tools provided instead.";

  if (request.case === "requestContextArgs") {
    const requestContext = create(RequestContextSchema, {
      rules: [],
      repositoryInfo: [],
      tools: mcpTools,
      gitRepos: [],
      projectLayouts: [],
      mcpInstructions: [],
      fileContents: {},
      customSubagents: [],
    });
    const result = create(RequestContextResultSchema, {
      result: {
        case: "success",
        value: create(RequestContextSuccessSchema, { requestContext }),
      },
    });
    sendExecResult(execMsg, "requestContextResult", result, sendFrame);
    return;
  }

  if (request.case === "mcpArgs") {
    const mcpArgs = request.value;
    const decoded = decodeMcpArgsMap(mcpArgs.args);
    onMcpExec({
      execId: execMsg.execId,
      execMsgId: execMsg.id,
      toolCallId: mcpArgs.toolCallId || crypto.randomUUID(),
      toolName: mcpArgs.toolName || mcpArgs.name,
      decodedArgs: JSON.stringify(decoded),
    });
    return;
  }

  // Reject native Cursor tools so model falls back to MCP tools
  if (request.case === "readArgs") {
    const args = request.value;
    sendExecResult(
      execMsg,
      "readResult",
      create(ReadResultSchema, {
        result: {
          case: "rejected",
          value: create(ReadRejectedSchema, {
            path: args.path,
            reason: REJECT_REASON,
          }),
        },
      }),
      sendFrame,
    );
    return;
  }
  if (request.case === "lsArgs") {
    const args = request.value;
    sendExecResult(
      execMsg,
      "lsResult",
      create(LsResultSchema, {
        result: {
          case: "rejected",
          value: create(LsRejectedSchema, {
            path: args.path,
            reason: REJECT_REASON,
          }),
        },
      }),
      sendFrame,
    );
    return;
  }
  if (request.case === "grepArgs") {
    sendExecResult(
      execMsg,
      "grepResult",
      create(GrepResultSchema, {
        result: {
          case: "error",
          value: create(GrepErrorSchema, { error: REJECT_REASON }),
        },
      }),
      sendFrame,
    );
    return;
  }
  if (request.case === "writeArgs") {
    const args = request.value;
    sendExecResult(
      execMsg,
      "writeResult",
      create(WriteResultSchema, {
        result: {
          case: "rejected",
          value: create(WriteRejectedSchema, {
            path: args.path,
            reason: REJECT_REASON,
          }),
        },
      }),
      sendFrame,
    );
    return;
  }
  if (request.case === "deleteArgs") {
    const args = request.value;
    sendExecResult(
      execMsg,
      "deleteResult",
      create(DeleteResultSchema, {
        result: {
          case: "rejected",
          value: create(DeleteRejectedSchema, {
            path: args.path,
            reason: REJECT_REASON,
          }),
        },
      }),
      sendFrame,
    );
    return;
  }
  if (request.case === "shellArgs") {
    const args = request.value;
    sendExecResult(
      execMsg,
      "shellResult",
      create(ShellResultSchema, {
        result: {
          case: "rejected",
          value: create(ShellRejectedSchema, {
            command: args.command,
            workingDirectory: args.workingDirectory,
            reason: REJECT_REASON,
            isReadonly: false,
          }),
        },
      }),
      sendFrame,
    );
    return;
  }
  if (request.case === "shellStreamArgs") {
    const args = request.value;
    sendExecResult(
      execMsg,
      "shellStream",
      create(ShellStreamSchema, {
        event: {
          case: "rejected",
          value: create(ShellRejectedSchema, {
            command: args.command,
            workingDirectory: args.workingDirectory,
            reason: REJECT_REASON,
            isReadonly: false,
          }),
        },
      }),
      sendFrame,
    );
    return;
  }
  if (request.case === "backgroundShellSpawnArgs") {
    const args = request.value;
    sendExecResult(
      execMsg,
      "backgroundShellSpawnResult",
      create(BackgroundShellSpawnResultSchema, {
        result: {
          case: "rejected",
          value: create(ShellRejectedSchema, {
            command: args.command,
            workingDirectory: args.workingDirectory,
            reason: REJECT_REASON,
            isReadonly: false,
          }),
        },
      }),
      sendFrame,
    );
    return;
  }
  if (request.case === "writeShellStdinArgs") {
    sendExecResult(
      execMsg,
      "writeShellStdinResult",
      create(WriteShellStdinResultSchema, {
        result: {
          case: "error",
          value: create(WriteShellStdinErrorSchema, { error: REJECT_REASON }),
        },
      }),
      sendFrame,
    );
    return;
  }
  if (request.case === "fetchArgs") {
    const args = request.value;
    sendExecResult(
      execMsg,
      "fetchResult",
      create(FetchResultSchema, {
        result: {
          case: "error",
          value: create(FetchErrorSchema, {
            url: args.url,
            error: REJECT_REASON,
          }),
        },
      }),
      sendFrame,
    );
    return;
  }
  const execCase = request.case;
  if (execCase === undefined) {
    warnUnknownExec(execMsg, log);
    return;
  }
  if (isEmptyResultRequest(execCase)) {
    replyWithEmptyResult(execMsg, execCase, sendFrame, log);
    return;
  }
  // A case the generated schema names but this table does not cover. Its result
  // case is not derivable from the name (some differ in field number), so send
  // nothing rather than guess; the stall timeout then retries the turn.
  if (!warnedUnknownExecCases.has(execCase)) {
    warnedUnknownExecCases.add(execCase);
    console.error(
      `[cursor-provider] Unhandled exec request "${execCase}". Bridge may stall.`,
    );
  }
  log("exec.unhandled", { execCase });
}

type ExecRequestCase = NonNullable<ExecServerMessage["message"]["case"]>;
type ExecResult = Exclude<ExecClientMessage["message"], { case: undefined }>;
type ExecResultCase = ExecResult["case"];
/** The generated payload type for one result case. */
type ExecResultValue<C extends ExecResultCase> = Extract<ExecResult, { case: C }>["value"];

/**
 * Exec requests the proxy does not implement, answered with an empty message of
 * the generated result type so Cursor does not wait for the stall timeout. The
 * pairing comes from the cursor-agent 2026.12.10 schema; two result cases use a
 * different field number from their request (52 -> 55, 60 -> 57). Empty
 * payloads are deliberate: they are what these requests have always received,
 * and choosing an error or rejection variant would be new policy.
 */
const EMPTY_EXEC_RESULTS = {
  diagnosticsArgs: "diagnosticsResult",
  listMcpResourcesExecArgs: "listMcpResourcesExecResult",
  readMcpResourceExecArgs: "readMcpResourceExecResult",
  recordScreenArgs: "recordScreenResult",
  computerUseArgs: "computerUseResult",
  executeHookArgs: "executeHookResult",
  subagentArgs: "subagentResult",
  redactedReadArgs: "redactedReadResult",
  forceBackgroundShellArgs: "forceBackgroundShellResult",
  forceBackgroundSubagentArgs: "forceBackgroundSubagentResult",
  mcpStateExecArgs: "mcpStateExecResult",
  subagentAwaitArgs: "subagentAwaitResult",
  smartModeClassifierArgs: "smartModeClassifierResult",
  canvasDiagnosticsArgs: "canvasDiagnosticsResult",
  shellAllowlistPrecheckArgs: "shellAllowlistPrecheckResult",
  mcpAllowlistPrecheckArgs: "mcpAllowlistPrecheckResult",
  webFetchAllowlistPrecheckArgs: "webFetchAllowlistPrecheckResult",
  gitDiffRequest: "gitDiffResponse",
  miniSweAgentBashArgs: "miniSweAgentBashResult",
  conversationSearchArgs: "conversationSearchResult",
  agentStoreConflictArgs: "agentStoreConflictResult",
  computerUseEndTurnArgs: "computerUseEndTurnResult",
} as const satisfies Partial<Record<ExecRequestCase, ExecResultCase>>;

/**
 * Empty replies not recorded in the debug log. diagnostics and the four MCP
 * resource, screen and computer-use requests were never logged; Cursor asks
 * for MCP server state every turn, and Pi's tools already reach it through the
 * request context.
 */
type EmptyResultRequest = keyof typeof EMPTY_EXEC_RESULTS;

function isEmptyResultRequest(requestCase: ExecRequestCase): requestCase is EmptyResultRequest {
  return Object.hasOwn(EMPTY_EXEC_RESULTS, requestCase);
}

const QUIET_EMPTY_EXEC_RESULTS = new Set<ExecRequestCase>([
  "diagnosticsArgs",
  "listMcpResourcesExecArgs",
  "readMcpResourceExecArgs",
  "recordScreenArgs",
  "computerUseArgs",
  "mcpStateExecArgs",
]);

/** Unhandled request cases and unknown field numbers, each warned about once. */
const warnedUnknownExecCases = new Set<string>();
const warnedUnknownExecFields = new Set<number>();

/**
 * Logs an exec message with no request case the generated schema knows. Plain
 * metadata (id, exec_id, machine_id, flags) decodes as known fields and leaves
 * nothing to report. Unknown fields get one warning per field number and no
 * reply, since their result field cannot be known.
 */
function warnUnknownExec(execMsg: ExecServerMessage, log: ExecLog): void {
  const unknownFieldNumbers = (execMsg.$unknown ?? []).map((f) => f.no);
  if (unknownFieldNumbers.length === 0) return;
  const fresh = unknownFieldNumbers.filter((no) => !warnedUnknownExecFields.has(no));
  if (fresh.length > 0) {
    for (const no of fresh) warnedUnknownExecFields.add(no);
    console.error(
      "[cursor-provider] Unrecognised exec request (fields %s). Bridge may stall.",
      unknownFieldNumbers.join(", "),
    );
  }
  log("exec.unhandled", { unknownFieldNumbers });
}

/** Answers `execMsg` with an empty message of the generated result type paired with `requestCase`. */
function replyWithEmptyResult(
  execMsg: ExecServerMessage,
  requestCase: EmptyResultRequest,
  sendFrame: (data: Uint8Array) => void,
  log: ExecLog,
): void {
  const result = emptyExecResult(EMPTY_EXEC_RESULTS[requestCase]);
  if (!QUIET_EMPTY_EXEC_RESULTS.has(requestCase)) {
    // Event name predates RPC-03, when these requests decoded as unknown fields.
    log("exec.unknownReplied", {
      requestField: ExecServerMessageSchema.field[requestCase].number,
      resultField: ExecClientMessageSchema.field[result.case].number,
    });
  }
  sendFrame(execResultFrame(execMsg.id, execMsg.execId, result));
}

/**
 * The only untyped boundary in exec dispatch: builds an empty result for a case
 * chosen at runtime. The schema lookup proves the case is a message field and
 * `create` builds that field's own message type, so the result matches its
 * case; TypeScript cannot correlate the two through the descriptor. The
 * "typed exec replies" tests in `exec.test.ts` decode every table entry.
 */
function emptyExecResult(resultCase: ExecResultCase): ExecResult {
  const field = ExecClientMessageSchema.field[resultCase];
  if (field.fieldKind !== "message") throw new Error(`exec result ${resultCase} is not a message`);
  return { case: resultCase, value: create(field.message) } as ExecResult;
}

function sendExecResult<C extends ExecResultCase>(
  execMsg: ExecServerMessage,
  messageCase: C,
  value: ExecResultValue<C>,
  sendFrame: (data: Uint8Array) => void,
): void {
  // A generic case/value pair narrows to the union only through a cast;
  // the signature above already ties `value` to `messageCase`.
  const result = { case: messageCase, value } as ExecResult;
  sendFrame(execResultFrame(execMsg.id, execMsg.execId, result));
}

/** Frames an ExecClientMessage result correlated by `id` and `execId`. */
function execResultFrame(id: number, execId: string, message: ExecResult): Uint8Array {
  const execClientMessage = create(ExecClientMessageSchema, { id, execId, message });
  const clientMessage = create(AgentClientMessageSchema, {
    message: { case: "execClientMessage", value: execClientMessage },
  });
  return frameConnectMessage(toBinary(AgentClientMessageSchema, clientMessage));
}

/** MCP result carrying Pi's tool output as one text item. */
export function mcpToolResultFrame(exec: PendingExec, text: string): Uint8Array {
  const mcpResult = create(McpResultSchema, {
    result: {
      case: "success",
      value: create(McpSuccessSchema, {
        content: [
          create(McpToolResultContentItemSchema, {
            content: {
              case: "text",
              value: create(McpTextContentSchema, { text }),
            },
          }),
        ],
        isError: false,
      }),
    },
  });
  return execResultFrame(exec.execMsgId, exec.execId, { case: "mcpResult", value: mcpResult });
}

/** MCP error result, for tool calls the caller cannot run. */
export function mcpToolErrorFrame(exec: PendingExec, error: string): Uint8Array {
  const mcpResult = create(McpResultSchema, {
    result: { case: "error", value: create(McpErrorSchema, { error }) },
  });
  return execResultFrame(exec.execMsgId, exec.execId, { case: "mcpResult", value: mcpResult });
}
