// Synthetic fixtures shared by the proxy test suites. Everything here is
// stateless: each test builds its own bridges and turns.
import { expect } from "vitest";
import { request as httpRequest } from "node:http";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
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
} from "./proto/agent_pb.ts";
import type { buildCursorRequest, ParsedTurn } from "./proxy.ts";

// ── Turn fixtures ──

export const msg = (role: "user" | "assistant" | "system", content: string) => ({
  role,
  content,
});
export const assistantStep = (text: string) =>
  ({ kind: "assistantText", text }) as const;
export const toolStep = (
  toolCallId: string,
  toolName: string,
  args: Record<string, unknown>,
  result?: { content: string; isError: boolean },
) =>
  ({
    kind: "toolCall",
    toolCallId,
    toolName,
    arguments: args,
    ...(result ? { result } : {}),
  }) as const;
export const turn = (
  userText: string,
  steps: ParsedTurn["steps"] = [],
  images: ParsedTurn["images"] = [],
): ParsedTurn => ({ userText, images, steps });

export function decodeRunRequest(payload: ReturnType<typeof buildCursorRequest>) {
  const clientMsg = fromBinary(AgentClientMessageSchema, payload.requestBytes);
  expect(clientMsg.message.case).toBe("runRequest");
  return clientMsg.message.value as any;
}

// ── Fake Cursor bridge ──

export function frameConnectMessageForTest(data: Uint8Array, flags = 0): Buffer {
  const frame = Buffer.alloc(5 + data.length);
  frame[0] = flags;
  frame.writeUInt32BE(data.length, 1);
  frame.set(data, 5);
  return frame;
}

export function decodeConnectFramesForTest(data: Uint8Array): Uint8Array[] {
  const frames: Uint8Array[] = [];
  let pending = Buffer.from(data);
  while (pending.length >= 5) {
    const length = pending.readUInt32BE(1);
    if (pending.length < 5 + length) break;
    frames.push(pending.subarray(5, 5 + length));
    pending = pending.subarray(5 + length);
  }
  return frames;
}

export class FakeBridge {
  readonly proc = {
    kill: () => {
      this.close(143);
      return true;
    },
  };

  private aliveState = true;
  private dataCb: ((chunk: Buffer) => void) | null = null;
  private closeCb: ((code: number) => void) | null = null;
  private pendingCloseCode: number | null = null;
  private pendingServerChunks: Buffer[] = [];
  readonly clientMessages: any[] = [];
  readonly options: { accessToken: string; rpcPath: string; url?: string; unary?: boolean };
  private readonly onClientMessage?: (message: any, bridge: FakeBridge) => void;

  constructor(
    options: { accessToken: string; rpcPath: string; url?: string; unary?: boolean },
    onClientMessage?: (message: any, bridge: FakeBridge) => void,
  ) {
    this.options = options;
    this.onClientMessage = onClientMessage;
  }

  get alive() {
    return this.aliveState;
  }

  write(data: Uint8Array) {
    for (const frame of decodeConnectFramesForTest(data)) {
      const clientMessage = fromBinary(AgentClientMessageSchema, frame);
      this.clientMessages.push(clientMessage);
      this.onClientMessage?.(clientMessage, this);
    }
  }

  end() {
    this.close(0);
  }

  unref() {}

  onData(cb: (chunk: Buffer) => void) {
    this.dataCb = cb;
    for (const chunk of this.pendingServerChunks.splice(0)) cb(chunk);
  }

  onClose(cb: (code: number) => void) {
    if (this.pendingCloseCode !== null) {
      const code = this.pendingCloseCode;
      queueMicrotask(() => cb(code));
      return;
    }
    this.closeCb = cb;
  }

  status = 200;
  getStderr() {
    return { responseHeaders: { status: this.status, grpcStatus: null } };
  }

  emitServerMessage(message: any) {
    const payload = toBinary(AgentServerMessageSchema, message);
    this.emitChunk(frameConnectMessageForTest(payload));
  }

  emitEndStream(payload: Record<string, unknown> = {}) {
    const bytes = new TextEncoder().encode(JSON.stringify(payload));
    this.emitChunk(frameConnectMessageForTest(bytes, 0b00000010));
  }

  close(code = 0) {
    if (!this.aliveState) return;
    this.aliveState = false;
    if (this.closeCb) {
      const cb = this.closeCb;
      queueMicrotask(() => cb(code));
    } else {
      this.pendingCloseCode = code;
    }
  }

  emitChunk(chunk: Buffer) {
    if (this.dataCb) {
      this.dataCb(chunk);
    } else {
      this.pendingServerChunks.push(chunk);
    }
  }
}

export function makeTextDeltaMessage(text: string) {
  return create(AgentServerMessageSchema, {
    message: {
      case: "interactionUpdate",
      value: create(InteractionUpdateSchema, {
        message: {
          case: "textDelta",
          value: create(TextDeltaUpdateSchema, { text }),
        },
      }),
    },
  });
}

export function makeCheckpointMessage() {
  return create(AgentServerMessageSchema, {
    message: {
      case: "conversationCheckpointUpdate",
      value: create(ConversationStateStructureSchema, {}),
    },
  });
}

export function makeSetBlobMessage(blobId: Uint8Array, blobData: Uint8Array) {
  return create(AgentServerMessageSchema, {
    message: {
      case: "kvServerMessage",
      value: create(KvServerMessageSchema, {
        id: 1,
        message: {
          case: "setBlobArgs",
          value: create(SetBlobArgsSchema, { blobId, blobData }),
        },
      }),
    },
  });
}

export function makeMcpExecMessage(
  toolCallId: string,
  toolName: string,
  args: Record<string, string>,
) {
  return create(AgentServerMessageSchema, {
    message: {
      case: "execServerMessage",
      value: create(ExecServerMessageSchema, {
        id: 1,
        execId: "exec-1",
        message: {
          case: "mcpArgs",
          value: create(McpArgsSchema, {
            name: toolName,
            toolName,
            toolCallId,
            providerIdentifier: "pi",
            args: Object.fromEntries(
              Object.entries(args).map(([key, value]) => [
                key,
                create(ValueSchema, { kind: { case: "stringValue", value } }),
              ]),
            ),
          }),
        },
      }),
    },
  });
}

export async function postChatCompletion(port: number, body: Record<string, unknown>) {
  const { getProxyAuthToken } = await import("./proxy.ts");
  return new Promise<{ statusCode: number; body: string }>(
    (resolve, reject) => {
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
          let data = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            data += chunk;
          });
          res.on("end", () =>
            resolve({ statusCode: res.statusCode ?? 0, body: data }),
          );
          res.on("error", reject);
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify(body));
    },
  );
}
