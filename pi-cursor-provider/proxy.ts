/**
 * Local OpenAI-compatible proxy: translates /v1/chat/completions to Cursor's gRPC protocol.
 *
 * Based on https://github.com/ephraimduncan/opencode-cursor by Ephraim Duncan.
 * Uses Node's http2 via a child process bridge (h2-bridge.mjs).
 */
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createDebugLogger } from "./secure-log.js";
import { resolveModelId } from "./model-ids.js";
import { BridgeLifecycle } from "./bridge-lifecycle.js";
import { createConnectFrameParser, decodeConnectUnaryBody, frameConnectMessage, prematureEOF } from "./connect-frames.js";
import {
  buildMcpToolDefinitions,
  handleExecMessage,
  mcpToolErrorFrame,
  mcpToolResultFrame,
  type PendingExec,
} from "./tool-dispatch.js";
import {
  type CursorModel,
  inferContextWindow,
  isModelCacheFresh,
  normalizeCursorModels,
  parseModelCache,
  serializeModelCache,
} from "./model-catalog.js";
export { type CursorModel, inferContextWindow } from "./model-catalog.js";
import {
  buildCursorRequest as buildConversationRequest,
  commitConversation,
  type CursorRequestPayload,
  type ParsedImage,
  type ParsedToolCallStep,
  type ParsedToolResult,
  type ParsedTurn,
  type ParsedTurnStep,
  type StoredConversation,
} from "./conversation-state.js";
export type {
  ParsedAssistantTextStep,
  ParsedImage,
  ParsedToolCallStep,
  ParsedToolResult,
  ParsedTurn,
  ParsedTurnStep,
  StoredConversation,
} from "./conversation-state.js";
import { parseCursorError as parseConnectEndStream, type CursorUpstreamError as ConnectEndStreamError } from "./cursor-errors.js";
export { resolveModelId } from "./model-ids.js";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { resolve as pathResolve, dirname, join as pathJoin } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AgentClientMessageSchema,
  AgentServerMessageSchema,
  CancelActionSchema,
  ClientHeartbeatSchema,
  ConversationActionSchema,
  ConversationStateStructureSchema,
  GetBlobResultSchema,
  KvClientMessageSchema,
  SetBlobResultSchema,
  GetUsableModelsRequestSchema,
  GetUsableModelsResponseSchema,
  type AgentServerMessage,
  type KvClientMessage,
  type KvServerMessage,
  type McpToolDefinition,
} from "./proto/agent_pb.js";

const CURSOR_API_URL = "https://api2.cursor.sh";
// Use import.meta.url for bridge path resolution (jiti supports this)
const BRIDGE_PATH = pathResolve(
  dirname(fileURLToPath(import.meta.url)),
  "h2-bridge.mjs",
);

// ── Types ──

interface OpenAIToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface ContentPart {
  type: string;
  text?: string;
  image_url?: { url: string };
}

interface OpenAIMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null | ContentPart[];
  tool_call_id?: string;
  tool_calls?: OpenAIToolCall[];
}

interface OpenAIToolDef {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

interface ChatCompletionRequest {
  model: string;
  messages: OpenAIMessage[];
  stream?: boolean;
  temperature?: number;
  max_tokens?: number;
  tools?: OpenAIToolDef[];
  tool_choice?: unknown;
  reasoning_effort?: string;
  user?: string;
  pi_session_id?: string;
}

interface StderrData {
  responseHeaders?: { status: number; grpcStatus: number | null };
  exitReason?: "timeout" | "connection_error" | "stream_error";
}

interface BridgeHandle {
  proc: Pick<ChildProcess, "kill">;
  readonly alive: boolean;
  write(data: Uint8Array): void;
  end(): void;
  unref(): void;
  onData(cb: (chunk: Buffer) => void): void;
  onClose(cb: (code: number) => void): void;
  getStderr(): StderrData;
}

export type BridgeFactory = (options: SpawnBridgeOptions) => BridgeHandle;

interface ActiveBridge {
  bridge: BridgeHandle;
  heartbeatTimer: ReturnType<typeof setInterval>;
  blobStore: Map<string, Uint8Array>;
  mcpTools: McpToolDefinition[];
  pendingExecs: PendingExec[];
  currentTurn: ParsedTurn;
  lastTotalTokens: number;
}

interface StreamState {
  toolCallIndex: number;
  pendingExecs: PendingExec[];
  outputTokens: number;
  /** usedTokens from Cursor's ConversationTokenDetails. */
  totalTokens: number;
  /** maxTokens from Cursor's ConversationTokenDetails; 0 = not yet received. */
  cursorContextWindow: number;
  /** inferContextWindow(modelId) — our static estimate for this model. */
  inferredContextWindow: number;
}

interface ToolResultInfo {
  toolCallId: string;
  content: string;
}

function extractImagesFromContent(
  content: OpenAIMessage["content"],
): ParsedImage[] {
  if (!Array.isArray(content)) return [];
  const images: ParsedImage[] = [];
  for (const part of content) {
    if (part.type !== "image_url" || !part.image_url?.url) continue;
    const match = part.image_url.url.match(/^data:([^;]+);base64,(.+)$/);
    if (!match) continue;
    images.push({
      mimeType: match[1]!,
      data: Buffer.from(match[2]!, "base64"),
    });
  }
  return images;
}

interface ParsedMessages {
  systemPrompt: string;
  userText: string;
  userImages: ParsedImage[];
  turns: ParsedTurn[];
  toolResults: ToolResultInfo[];
}

// ── State ──

const lifecycle = new BridgeLifecycle<BridgeHandle, ActiveBridge>(sendCancelAction, bestEffortCleanup);
const { paused: activeBridges, running: sessionBridges } = lifecycle;
const conversationStates = new Map<string, StoredConversation>();
let bridgeFactory: BridgeFactory = spawnBridge;
let debugRequestCounter = 0;
const proxyDebugLog = createDebugLogger({
  fileEnv: "PI_CURSOR_PROVIDER_DEBUG_FILE",
  filePrefix: "pi-cursor-provider-debug",
  failureMessage: "[pi-cursor-provider] Cannot safely write debug log",
});

function truncateDebugString(value: string, max = 4000): string {
  return value.length > max
    ? `${value.slice(0, max)}…<truncated ${value.length - max} chars>`
    : value;
}

/** JSON-safe debug log value: secrets redacted, binary data summarized. */
type DebugValue =
  | null
  | undefined
  | string
  | number
  | boolean
  | DebugValue[]
  | { [key: string]: DebugValue };

function sanitizeForDebug(value: Record<string, unknown>): Record<string, DebugValue>;
function sanitizeForDebug(value: unknown): DebugValue;
function sanitizeForDebug(value: unknown): DebugValue {
  if (value == null) return value;
  if (typeof value === "string") return truncateDebugString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
    return {
      __type: value instanceof Uint8Array ? "Uint8Array" : "Buffer",
      byteLength: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex").slice(0, 16),
    };
  }
  if (Array.isArray(value)) return value.map((item) => sanitizeForDebug(item));
  if (value instanceof Map) {
    return {
      __type: "Map",
      size: value.size,
      entries: Array.from(value.entries())
        .slice(0, 20)
        .map(([k, v]) => [sanitizeForDebug(k), sanitizeForDebug(v)]),
    };
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).map(
      ([key, inner]) => {
        if (/^(?:authorization|proxy-authorization|cookie|set-cookie|accessToken|refreshToken|access|refresh|token|apiKey)$/i.test(key))
          return [key, "<redacted>"] as const;
        if (key === "data" && typeof inner === "string")
          return [key, `<redacted base64 ${inner.length} chars>`] as const;
        return [key, sanitizeForDebug(inner)] as const;
      },
    );
    return Object.fromEntries(entries);
  }
  return String(value);
}

function debugLog(event: string, data?: Record<string, unknown>): void {
  proxyDebugLog.write(event, () => (data ? sanitizeForDebug(data) : undefined));
}

function nextDebugRequestId(): string {
  debugRequestCounter += 1;
  return `req-${debugRequestCounter}`;
}

export const __testInternals = {
  createConnectFrameParser,
  startBridge,
  spawnBridge,
  bridgeNodeExecutable,
  readBody,
  activeBridges,
  sessionBridges,
  conversationStates,
  processServerMessage,
};

export function setBridgeFactoryForTests(factory?: BridgeFactory): void {
  bridgeFactory = factory ?? spawnBridge;
}

let proxyServer: ReturnType<typeof createServer> | undefined;
let proxyPort: number | undefined;
let proxyAccessTokenProvider: (() => Promise<string>) | undefined;
let proxyAuthToken: string | undefined;
let proxyStartPromise: Promise<number> | undefined;

export const MAX_PROXY_BODY_BYTES = 32 * 1024 * 1024;
const PROXY_BODY_TIMEOUT_MS = 30_000;


// ── Bridge spawn ──

function lpEncode(data: Uint8Array): Buffer {
  const buf = Buffer.alloc(4 + data.length);
  buf.writeUInt32BE(data.length, 0);
  buf.set(data, 4);
  return buf;
}

interface SpawnBridgeOptions {
  accessToken: string;
  rpcPath: string;
  url?: string;
  unary?: boolean;
}

function bridgeNodeExecutable(
  versions: NodeJS.ProcessVersions = process.versions,
  execPath = process.execPath,
): string {
  // The bridge specifically requires Node's HTTP/2 implementation, not Bun's.
  return versions.bun ? "node" : execPath;
}

function bestEffortCleanup(operation: string, cleanup: () => void): void {
  try {
    cleanup();
  } catch {
    // Cleanup must continue even when a pipe or child has already closed.
    debugLog("bridge.cleanup_failed", { operation });
  }
}

function spawnBridge(options: SpawnBridgeOptions, spawnProcess: typeof spawn = spawn): BridgeHandle {
  debugLog("bridge.spawn", {
    rpcPath: options.rpcPath,
    url: options.url ?? CURSOR_API_URL,
    unary: options.unary ?? false,
  });
  const proc = spawnProcess(bridgeNodeExecutable(), [BRIDGE_PATH], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const stderrData: StderrData = {};
  const cbs = {
    data: null as ((chunk: Buffer) => void) | null,
    close: null as ((code: number) => void) | null,
  };
  let processEnded = false;
  let exited = false;
  let exitCode = 1;
  let closeDelivered = false;
  let stderrBuf = "";
  let pending = Buffer.alloc(0);

  const notifyClose = () => {
    if (!exited || !cbs.close || closeDelivered) return;
    closeDelivered = true;
    cbs.close(exitCode);
  };
  const finish = (code: number) => {
    if (exited) return;
    exited = true;
    exitCode = code;
    pending = Buffer.alloc(0);
    stderrBuf = "";
    // Keep error listeners installed: destroying a pipe can still emit error.
    bestEffortCleanup("destroy.stdout", () => proc.stdout!.destroy());
    bestEffortCleanup("destroy.stdin", () => proc.stdin!.destroy());
    bestEffortCleanup("destroy.stderr", () => proc.stderr!.destroy());
    debugLog("bridge.exit", { rpcPath: options.rpcPath, exitCode });
    queueMicrotask(notifyClose);
  };
  const fail = () => {
    if (exited) return;
    stderrData.exitReason ??= "stream_error";
    finish(1);
    bestEffortCleanup("pipe.kill", () => proc.kill());
  };
  // Install these before the first write: ENOENT and EPIPE are asynchronous.
  // Never log exception details, which may contain request or credential data.
  proc.on("error", fail);
  proc.stdin!.on("error", fail);
  proc.stdout!.on("error", fail);
  proc.stderr!.on("error", fail);
  // exit can precede the last stderr headers and stdout bytes. close follows both pipes.
  proc.once("exit", () => { processEnded = true; });
  proc.once("close", (code) => finish(code ?? 1));

  proc.stderr!.on("data", (chunk: Buffer) => {
    if (exited) return;
    stderrBuf += chunk.toString("utf8");
    for (let nl = stderrBuf.indexOf("\n"); nl !== -1; nl = stderrBuf.indexOf("\n")) {
      const line = stderrBuf.slice(0, nl).trim();
      stderrBuf = stderrBuf.slice(nl + 1);
      if (!line) continue;
      debugLog("bridge.stderr", { rpcPath: options.rpcPath, line });
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed["type"] === "response_headers") {
          stderrData.responseHeaders = {
            status: parsed["status"] as number,
            grpcStatus: parsed["grpcStatus"] as number | null,
          };
        } else if (parsed["type"] === "exit_reason") {
          stderrData.exitReason = parsed["reason"] as StderrData["exitReason"];
        }
      } catch {
        // not structured JSON — ignore
      }
    }
  });
  proc.stdout!.on("data", (chunk: Buffer) => {
    if (exited) return;
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 4) {
      const len = pending.readUInt32BE(0);
      if (pending.length < 4 + len) break;
      const payload = pending.subarray(4, 4 + len);
      pending = pending.subarray(4 + len);
      cbs.data?.(Buffer.from(payload));
    }
  });

  const config = JSON.stringify({
    accessToken: options.accessToken,
    url: options.url ?? CURSOR_API_URL,
    path: options.rpcPath,
    unary: options.unary ?? false,
  });
  try {
    proc.stdin!.write(lpEncode(new TextEncoder().encode(config)));
  } catch {
    fail();
  }

  return {
    proc,
    get alive() { return !processEnded && !exited; },
    write(data: Uint8Array) {
      if (processEnded || exited) return;
      try { proc.stdin!.write(lpEncode(data)); } catch { fail(); }
    },
    end() {
      if (processEnded || exited) return;
      try {
        proc.stdin!.write(lpEncode(new Uint8Array(0)));
        proc.stdin!.end();
      } catch { fail(); }
    },
    onData(cb: (chunk: Buffer) => void) { cbs.data = cb; },
    unref() {
      try {
        proc.unref();
        (proc.stdout as { unref?: () => void } | null)?.unref?.();
      } catch {
        debugLog("bridge.cleanup_failed", { operation: "unref" });
      }
    },
    onClose(cb: (code: number) => void) {
      cbs.close = cb;
      if (exited) queueMicrotask(notifyClose);
    },
    getStderr() { return stderrData; },
  };
}

// ── Bridge failure classification ──

function chatHttpError(bridge: BridgeHandle): ConnectEndStreamError | null {
  const stderr = bridge.getStderr();
  const status = stderr.responseHeaders?.status;
  if (status == null || (status >= 200 && status < 300)) return null;
  return { code: "upstream_http_error", retryable: false,
    message: `HTTP ${status}: ${classifyBridgeFailure(1, stderr)}` };
}

function classifyBridgeFailure(code: number, stderr: StderrData): string {
  const hadHeaders = !!stderr.responseHeaders;
  const status = stderr.responseHeaders?.status;
  const reason = stderr.exitReason;

  // Timeout (exit 2 or explicit reason)
  if (code === 2 || reason === "timeout") {
    return hadHeaders
      ? "Cursor did not respond within 5 minutes — try again"
      : "Could not reach Cursor's API within 2 minutes — check your network";
  }

  // Connection or stream error (exit 1)
  if (status === 401 || status === 403) {
    return "Cursor authentication expired — run /login cursor to re-authenticate";
  }
  if (status === 429) {
    return "Cursor rate limited — try again shortly";
  }
  if (status !== undefined && status >= 500 && status < 600) {
    return `Cursor server error (${status}) — try again`;
  }
  if (!hadHeaders) {
    return "Could not connect to Cursor's API — check your network";
  }

  return `Cursor bridge terminated (exit ${code}) before response — try again or shorten the conversation`;
}

// ── Unary RPC (for model discovery) ──

async function callCursorUnaryRpc(options: {
  accessToken: string;
  rpcPath: string;
  requestBody: Uint8Array;
  url?: string;
  timeoutMs?: number;
}): Promise<{ body: Uint8Array; exitCode: number; timedOut: boolean }> {
  const bridge = bridgeFactory({
    accessToken: options.accessToken,
    rpcPath: options.rpcPath,
    url: options.url,
    unary: true,
  });
  const chunks: Buffer[] = [];
  return new Promise((resolve) => {
    let timedOut = false;
    const timeoutMs = options.timeoutMs ?? 5_000;
    const timeout =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            bestEffortCleanup("timeout.kill", () => bridge.proc.kill());
          }, timeoutMs)
        : undefined;

    bridge.onData((chunk) => {
      chunks.push(Buffer.from(chunk));
    });
    bridge.onClose((exitCode) => {
      if (timeout) clearTimeout(timeout);
      resolve({ body: Buffer.concat(chunks), exitCode, timedOut });
    });

    bridge.write(options.requestBody);
    bridge.end();
  });
}

// ── Model discovery ──

// Last discovered catalog, read synchronously at startup so models newer than
// the bundled snapshot are registered before Pi resolves enabledModels.
const MODEL_CACHE_DIR = pathJoin(homedir(), ".pi", "agent");
const MODEL_CACHE_PATH = pathJoin(MODEL_CACHE_DIR, "cursor-models-cache.json");
const DISCOVERY_TIMEOUT_MS = 15_000;
const DISCOVERY_ATTEMPTS = 3;

let cachedModels: CursorModel[] | null = null;
let cachedModelsAt = 0;

/** Load the last discovered model list from disk, if any. */
export function loadCachedModels(): CursorModel[] | null {
  try {
    return parseModelCache(readFileSync(MODEL_CACHE_PATH, "utf-8"));
  } catch {
    return null;
  }
}

function saveCachedModels(models: CursorModel[]): void {
  try {
    if (!existsSync(MODEL_CACHE_DIR)) mkdirSync(MODEL_CACHE_DIR, { recursive: true });
    writeFileSync(MODEL_CACHE_PATH, serializeModelCache(models), "utf-8");
  } catch {
    // Cache is best-effort; a write failure must not break discovery.
  }
}

/** Single discovery attempt. Returns the model list, or null on any failure. */
async function discoverCursorModelsOnce(
  apiKey: string,
): Promise<CursorModel[] | null> {
  const requestPayload = create(GetUsableModelsRequestSchema, {});
  const requestBody = toBinary(GetUsableModelsRequestSchema, requestPayload);
  const response = await callCursorUnaryRpc({
    accessToken: apiKey,
    rpcPath: "/agent.v1.AgentService/GetUsableModels",
    requestBody,
    timeoutMs: DISCOVERY_TIMEOUT_MS,
  });
  if (
    response.timedOut ||
    response.exitCode !== 0 ||
    response.body.length === 0
  ) {
    return null;
  }
  let decoded: ReturnType<typeof fromBinary<typeof GetUsableModelsResponseSchema>> | null = null;
  try {
    decoded = fromBinary(GetUsableModelsResponseSchema, response.body);
  } catch {
    // Some responses arrive Connect-framed rather than as a bare message.
    const body = decodeConnectUnaryBody(response.body);
    if (body) {
      try {
        decoded = fromBinary(GetUsableModelsResponseSchema, body);
      } catch {
        return null;
      }
    }
  }
  if (!decoded?.models?.length) return null;
  const models = normalizeCursorModels(decoded.models);
  return models.length > 0 ? models : null;
}

export async function getCursorModels(apiKey: string): Promise<CursorModel[]> {
  // Serve the in-memory list while it is still fresh.
  if (cachedModels && isModelCacheFresh(cachedModelsAt)) {
    return cachedModels;
  }
  for (let attempt = 1; attempt <= DISCOVERY_ATTEMPTS; attempt++) {
    try {
      const models = await discoverCursorModelsOnce(apiKey);
      if (models) {
        cachedModels = models;
        cachedModelsAt = Date.now();
        saveCachedModels(models);
        return models;
      }
    } catch (err) {
      console.error(
        "[cursor-provider] Model discovery failed:",
        err instanceof Error ? err.message : err,
      );
    }
    if (attempt < DISCOVERY_ATTEMPTS) {
      await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  }
  console.warn(
    "[cursor-provider] Model discovery returned no models; using cached/fallback list",
  );
  // Never regress to an empty list: prefer a stale in-memory list, then the
  // on-disk cache. Returning [] would make previously-visible models vanish.
  return cachedModels ?? loadCachedModels() ?? [];
}

// ── Proxy server ──

export function getProxyPort(): number | undefined {
  return proxyPort;
}

/** In-memory bearer for this proxy instance; never an upstream Cursor credential. */
export function getProxyAuthToken(): string {
  if (!proxyAuthToken || !proxyPort) throw new Error("Cursor proxy is not running");
  return proxyAuthToken;
}

class ProxyRequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function hasValidProxyAuth(req: IncomingMessage, token: string): boolean {
  const values = req.headersDistinct.authorization;
  if (values?.length !== 1) return false;
  const expected = Buffer.from(`Bearer ${token}`, "utf8");
  const provided = Buffer.from(values[0]!, "utf8");
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

function sendProxyError(res: ServerResponse, status: number, message: string): void {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    Connection: "close",
    ...(status === 401 ? { "WWW-Authenticate": "Bearer" } : {}),
  });
  res.end(JSON.stringify({ error: {
    message,
    type: status >= 500 ? "server_error" : "invalid_request_error",
    code: status >= 500 ? "internal_error" : "invalid_request",
  } }));
}

export async function startProxy(
  getAccessToken: () => Promise<string>,
): Promise<number> {
  proxyAccessTokenProvider = getAccessToken;
  if (proxyServer && proxyPort) return proxyPort;
  if (proxyStartPromise) return proxyStartPromise;

  const token = randomBytes(32).toString("hex");
  proxyAuthToken = token;
  const starting = new Promise<number>((resolve, reject) => {
    const server = createServer({
      maxHeaderSize: 16 * 1024,
      headersTimeout: 15_000,
      requestTimeout: PROXY_BODY_TIMEOUT_MS,
    }, async (req, res) => {
      // Authenticate before reading a body, recording request content, or resolving
      // credentials. Browser and DNS rebinding checks are defense in depth.
      res.setHeader("Connection", "close");
      // An aborted IncomingMessage can emit error after its aborted event.
      req.on("error", () => {});
      res.once("finish", () => {
        if (!req.complete) req.destroy();
      });
      let requestId: string | undefined;
      try {
        if (!hasValidProxyAuth(req, token) || proxyServer !== server) {
          throw new ProxyRequestError(401, "Proxy authentication required");
        }
        if (req.headersDistinct.origin !== undefined) {
          throw new ProxyRequestError(403, "Browser origins are not allowed");
        }
        const host = `127.0.0.1:${proxyPort}`;
        if (req.headersDistinct.host?.length !== 1 || req.headers.host !== host) {
          throw new ProxyRequestError(403, "Unexpected proxy host");
        }
        if (!req.url?.startsWith("/") || req.url.startsWith("//")) {
          throw new ProxyRequestError(400, "Invalid request target");
        }
        let pathname: string;
        try {
          const target = new URL(req.url, `http://${host}`);
          if (target.host !== host) throw new Error("Invalid host");
          pathname = target.pathname;
        } catch {
          throw new ProxyRequestError(400, "Invalid request target");
        }
        requestId = nextDebugRequestId();
        debugLog("http.request", { requestId, method: req.method, pathname });

        if (req.method === "GET" && pathname === "/v1/models") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ object: "list", data: [] }));
          return;
        }
        if (req.method !== "POST" || pathname !== "/v1/chat/completions") {
          sendProxyError(res, 404, "Not found");
          return;
        }
        if (req.headersDistinct["content-type"]?.length !== 1 ||
          !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(req.headers["content-type"] ?? "") ||
          (req.headers["content-encoding"] !== undefined && req.headers["content-encoding"] !== "identity")) {
          throw new ProxyRequestError(415, "Content-Type must be application/json with UTF-8 encoding");
        }
        const body = await readBody(req);
        let parsed: unknown;
        try {
          parsed = JSON.parse(body);
        } catch {
          throw new ProxyRequestError(400, "Malformed JSON request");
        }
        validateChatRequest(parsed);
        const parsedMessages = parseMessages(parsed.messages);
        if (!parsedMessages.userText && parsedMessages.toolResults.length === 0) {
          throw new ProxyRequestError(400, "No user message found");
        }
        // Shutdown may have occurred while the client was still sending its body.
        if (proxyServer !== server || !proxyAccessTokenProvider || res.destroyed) return;
        debugLog("http.chat.body", { requestId, body: parsed });
        const accessToken = await proxyAccessTokenProvider();
        if (proxyServer !== server || res.destroyed) return;
        await handleChatCompletion(parsed, accessToken, req, res, requestId, parsedMessages);
      } catch (error) {
        req.pause();
        const status = error instanceof ProxyRequestError ? error.status : 500;
        const message = error instanceof ProxyRequestError ? error.message : "Cursor proxy request failed";
        // Never send exception messages, stacks, request bodies, or credentials.
        debugLog("http.chat.error", { requestId, status });
        sendProxyError(res, status, message);
      }
    });
    proxyServer = server;
    server.on("connection", (socket) => socket.unref());
    server.once("error", () => {
      if (proxyServer === server) {
        proxyServer = undefined;
        proxyPort = undefined;
        proxyAuthToken = undefined;
        proxyAccessTokenProvider = undefined;
      }
      reject(new Error("Failed to bind Cursor proxy"));
    });
    server.once("close", () => reject(new Error("Cursor proxy stopped before startup")));
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (proxyServer === server && typeof addr === "object" && addr) {
        proxyPort = addr.port;
        server.unref();
        debugLog("proxy.start", { port: proxyPort });
        resolve(proxyPort);
      } else {
        server.close();
        reject(new Error("Failed to bind Cursor proxy"));
      }
    });
  });
  proxyStartPromise = starting;
  try {
    return await starting;
  } finally {
    if (proxyStartPromise === starting) proxyStartPromise = undefined;
  }
}

export function cleanupAllSessionState(): void {
  debugLog("session.cleanup_all", {
    activeBridgeCount: activeBridges.size,
    conversationCount: conversationStates.size,
  });
  conversationStates.clear();
  lifecycle.shutdown();
}

export function stopProxy(): void {
  debugLog("proxy.stop", { port: proxyPort });
  const server = proxyServer;
  proxyServer = undefined;
  proxyPort = undefined;
  proxyAuthToken = undefined;
  proxyAccessTokenProvider = undefined;
  proxyStartPromise = undefined;
  server?.close();
  server?.closeAllConnections();
  cleanupAllSessionState();
}

function readBody(req: IncomingMessage): Promise<string> {
  const declared = req.headers["content-length"];
  if (declared !== undefined) {
    if (!/^\d+$/.test(declared) || !Number.isSafeInteger(Number(declared))) {
      throw new ProxyRequestError(400, "Invalid Content-Length");
    }
    if (Number(declared) > MAX_PROXY_BODY_BYTES) {
      throw new ProxyRequestError(413, "Request body exceeds 32 MiB");
    }
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const timer = setTimeout(() => fail(new ProxyRequestError(408, "Request body timed out")), PROXY_BODY_TIMEOUT_MS);
    timer.unref();
    const cleanup = () => {
      clearTimeout(timer);
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("error", onError);
      req.removeListener("aborted", onAborted);
      req.removeListener("close", onClose);
    };
    const fail = (error: ProxyRequestError) => {
      if (settled) return;
      settled = true;
      cleanup();
      chunks.length = 0;
      req.pause();
      reject(error);
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_PROXY_BODY_BYTES) {
        fail(new ProxyRequestError(413, "Request body exceeds 32 MiB"));
      } else chunks.push(chunk);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const body = Buffer.concat(chunks, size).toString("utf8");
      chunks.length = 0;
      resolve(body);
    };
    const onError = () => fail(new ProxyRequestError(400, "Failed to read request body"));
    const onAborted = () => fail(new ProxyRequestError(400, "Request body aborted"));
    const onClose = () => { if (!req.complete) onAborted(); };
    req.on("data", onData);
    req.once("end", onEnd);
    req.once("error", onError);
    req.once("aborted", onAborted);
    req.once("close", onClose);
    if (req.destroyed) onAborted();
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validContent(value: unknown): boolean {
  return value == null || typeof value === "string" ||
    (Array.isArray(value) && value.every((part) =>
      isRecord(part) && typeof part.type === "string" &&
      (part.text === undefined || typeof part.text === "string") &&
      (part.image_url === undefined || (isRecord(part.image_url) && typeof part.image_url.url === "string"))));
}

function validateChatRequest(value: unknown): asserts value is ChatCompletionRequest {
  if (!isRecord(value) || typeof value.model !== "string" ||
    !value.model.trim() || value.model.length > 1024 ||
    !Array.isArray(value.messages) || value.messages.length === 0 ||
    !value.messages.every((message) =>
      isRecord(message) && typeof message.role === "string" &&
      ["system", "user", "assistant", "tool"].includes(message.role) && validContent(message.content) &&
      (message.tool_call_id === undefined || typeof message.tool_call_id === "string") &&
      (message.tool_calls == null || (Array.isArray(message.tool_calls) && message.tool_calls.every((call) =>
        isRecord(call) && typeof call.id === "string" && isRecord(call.function) &&
        typeof call.function.name === "string" && typeof call.function.arguments === "string")))) ||
    (value.stream !== undefined && typeof value.stream !== "boolean") ||
    (value.reasoning_effort !== undefined && typeof value.reasoning_effort !== "string") ||
    (value.tools != null && (!Array.isArray(value.tools) || !value.tools.every((tool) =>
      isRecord(tool) && isRecord(tool.function) && typeof tool.function.name === "string" &&
      (tool.function.description === undefined || typeof tool.function.description === "string") &&
      (tool.function.parameters == null || isRecord(tool.function.parameters)))))) {
    throw new ProxyRequestError(400, "Invalid chat completion request");
  }
}

// ── Request handling ──

async function handleChatCompletion(
  body: ChatCompletionRequest,
  accessToken: string,
  req: IncomingMessage,
  res: ServerResponse,
  requestId: string,
  parsedMessages: ParsedMessages,
): Promise<void> {
  const { systemPrompt, userText, userImages, turns, toolResults } = parsedMessages;
  const modelId = resolveModelId(body.model, body.reasoning_effort);
  const tools = body.tools ?? [];

  debugLog("chat.parsed_messages", {
    requestId,
    systemPrompt,
    userText,
    turns,
    toolResults,
    messageCount: body.messages.length,
    model: body.model,
    resolvedModelId: modelId,
    stream: body.stream !== false,
  });

  const sessionId = derivePiSessionId(body);
  const bridgeKey = deriveBridgeKey(body.messages, sessionId);
  const convKey = deriveConversationKey(body.messages, sessionId);
  const activeBridge = activeBridges.get(bridgeKey);
  debugLog("chat.session_keys", {
    requestId,
    sessionId,
    bridgeKey,
    convKey,
    hasActiveBridge: !!activeBridge,
  });

  if (activeBridge && toolResults.length > 0) {
    debugLog("chat.resume_tool_results", {
      requestId,
      bridgeKey,
      toolResults,
      pendingExecs: activeBridge.pendingExecs,
    });
    lifecycle.claimPaused(bridgeKey);
    if (activeBridge.bridge.alive) {
      await handleToolResultResume(
        activeBridge,
        toolResults,
        modelId,
        bridgeKey,
        convKey,
        turns,
        req,
        res,
        body.stream !== false,
        requestId,
      );
      return;
    }
    lifecycle.closed(bridgeKey, activeBridge.bridge, activeBridge.heartbeatTimer);
    activeBridge.bridge.end();
  }

  if (activeBridge && activeBridges.has(bridgeKey)) {
    lifecycle.dispose(bridgeKey);
  }

  let stored = conversationStates.get(convKey);
  debugLog("chat.stored_state.before", { requestId, convKey, stored });
  if (!stored) {
    stored = {
      conversationId: deterministicConversationId(convKey),
      checkpoint: null,
      blobStore: new Map(),
    };
    conversationStates.set(convKey, stored);
  }

  stored.systemPrompt = systemPrompt;

  const mcpTools = buildMcpToolDefinitions(tools);
  const effectiveUserText =
    userText ||
    (toolResults.length > 0
      ? toolResults.map((r) => r.content).join("\n")
      : "");
  if (!stored.checkpoint) {
    debugLog("chat.no_checkpoint", {
      requestId,
      convKey,
      conversationId: stored.conversationId,
    });
  }
  const payload = buildCursorRequest(
    modelId,
    systemPrompt,
    effectiveUserText,
    turns,
    stored.conversationId,
    stored.checkpoint,
    stored.blobStore,
    userImages,
  );
  debugLog("chat.cursor_request", {
    requestId,
    conversationId: stored.conversationId,
    effectiveUserText,
    turnCount: turns.length,
    hasCheckpoint: !!stored.checkpoint,
    payload,
  });
  payload.mcpTools = mcpTools;

  const currentTurn: ParsedTurn = {
    userText: effectiveUserText,
    images: userImages,
    steps: [],
  };

  if (body.stream === false) {
    debugLog("chat.dispatch_nonstream", { requestId, bridgeKey, convKey });
    await writeBufferedResponse(
      { ...startBridge(accessToken, payload.requestBytes, bridgeKey), blobStore: payload.blobStore, mcpTools },
      modelId,
      bridgeKey,
      convKey,
      turns,
      currentTurn,
      req,
      res,
      requestId,
    );
  } else {
    debugLog("chat.dispatch_stream", { requestId, bridgeKey, convKey });
    handleStreamingResponse(
      payload,
      accessToken,
      modelId,
      bridgeKey,
      convKey,
      turns,
      currentTurn,
      req,
      res,
      requestId,
    );
  }
}

// ── Message parsing ──

function textContent(content: OpenAIMessage["content"]): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  return content
    .filter((p) => p.type === "text" && p.text)
    .map((p) => p.text!)
    .join("\n");
}

function parseToolCallArguments(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return raw ? { __raw: raw } : {};
  }
}

function isToolCallStep(step: ParsedTurnStep): step is ParsedToolCallStep {
  return step.kind === "toolCall";
}

function getTurnToolCallResults(
  turn: ParsedTurn,
): Map<string, ParsedToolResult> {
  const results = new Map<string, ParsedToolResult>();
  for (const step of turn.steps) {
    if (step.kind === "toolCall" && step.result)
      results.set(step.toolCallId, step.result);
  }
  return results;
}

function appendAssistantTextToTurn(turn: ParsedTurn, text: string): void {
  if (!text) return;
  const last = turn.steps.at(-1);
  if (last?.kind === "assistantText") {
    last.text += text;
  } else {
    turn.steps.push({ kind: "assistantText", text });
  }
}

function stripTurnRuntimeState(
  turn: ParsedTurn & {
    toolCallById?: Map<string, ParsedToolCallStep>;
    sawToolResult?: boolean;
    sawAssistantAfterToolResult?: boolean;
  },
): ParsedTurn {
  return { userText: turn.userText, images: turn.images, steps: turn.steps };
}

export function parseMessages(messages: OpenAIMessage[]): ParsedMessages {
  let systemPrompt = "You are a helpful assistant.";
  const turns: ParsedTurn[] = [];

  debugLog("parse_messages.start", { messages });

  const systemParts = messages
    .filter((m) => m.role === "system")
    .map((m) => textContent(m.content));
  if (systemParts.length > 0) systemPrompt = systemParts.join("\n");

  const nonSystem = messages.filter((m) => m.role !== "system");
  let currentTurn:
    | (ParsedTurn & {
        toolCallById: Map<string, ParsedToolCallStep>;
        sawToolResult: boolean;
        sawAssistantAfterToolResult: boolean;
      })
    | null = null;

  const finalizeCurrentTurn = () => {
    if (!currentTurn) return;
    turns.push(stripTurnRuntimeState(currentTurn));
    currentTurn = null;
  };

  for (const msg of nonSystem) {
    if (msg.role === "user") {
      finalizeCurrentTurn();
      currentTurn = {
        userText: textContent(msg.content),
        images: extractImagesFromContent(msg.content),
        steps: [],
        toolCallById: new Map(),
        sawToolResult: false,
        sawAssistantAfterToolResult: false,
      };
      continue;
    }

    if (!currentTurn) continue;

    if (msg.role === "assistant") {
      const text = textContent(msg.content);
      if (text) {
        if (currentTurn.sawToolResult)
          currentTurn.sawAssistantAfterToolResult = true;
        currentTurn.steps.push({ kind: "assistantText", text });
      }

      for (const toolCall of msg.tool_calls ?? []) {
        const step: ParsedToolCallStep = {
          kind: "toolCall",
          toolCallId: toolCall.id,
          toolName: toolCall.function.name,
          arguments: parseToolCallArguments(toolCall.function.arguments),
        };
        currentTurn.steps.push(step);
        currentTurn.toolCallById.set(step.toolCallId, step);
      }
      continue;
    }

    if (msg.role === "tool") {
      const toolCallId = msg.tool_call_id ?? "";
      const content = textContent(msg.content);
      const existing = toolCallId
        ? currentTurn.toolCallById.get(toolCallId)
        : undefined;
      if (existing) {
        existing.result = { content, isError: false };
      } else {
        const step: ParsedToolCallStep = {
          kind: "toolCall",
          toolCallId,
          toolName: "",
          arguments: {},
          result: { content, isError: false },
        };
        currentTurn.steps.push(step);
        if (toolCallId) currentTurn.toolCallById.set(toolCallId, step);
      }
      currentTurn.sawToolResult = true;
    }
  }

  let userText = "";
  let userImages: ParsedImage[] = [];
  let toolResults: ToolResultInfo[] = [];

  if (currentTurn) {
    const toolCallSteps = currentTurn.steps.filter(isToolCallStep);
    const hasAnyToolResults = toolCallSteps.some((step) => step.result);
    const lastStep = currentTurn.steps.at(-1);
    const isToolContinuation = lastStep?.kind === "toolCall";

    if (currentTurn.steps.length === 0 || isToolContinuation) {
      userText = currentTurn.userText;
      userImages = currentTurn.images;
      if (hasAnyToolResults) {
        toolResults = toolCallSteps
          .filter((step) => step.result)
          .map((step) => ({
            toolCallId: step.toolCallId,
            content: step.result!.content,
          }));
      }
    } else {
      turns.push(stripTurnRuntimeState(currentTurn));
    }
  }

  const parsed = { systemPrompt, userText, userImages, turns, toolResults };
  debugLog("parse_messages.end", parsed);
  return parsed;
}

// ── Build Cursor protobuf request ──

export function buildCursorRequest(
  modelId: string,
  systemPrompt: string,
  userText: string,
  turns: ParsedTurn[],
  conversationId: string,
  checkpoint: Uint8Array | null,
  existingBlobStore?: Map<string, Uint8Array>,
  userImages?: ParsedImage[],
): CursorRequestPayload {
  return buildConversationRequest(
    debugLog, modelId, systemPrompt, userText, turns, conversationId,
    checkpoint, existingBlobStore, userImages,
  );
}

// ── Server message processing ──

function processServerMessage(
  msg: AgentServerMessage,
  blobStore: Map<string, Uint8Array>,
  mcpTools: McpToolDefinition[],
  sendFrame: (data: Uint8Array) => void,
  state: StreamState,
  onText: (text: string, isThinking?: boolean) => void,
  onMcpExec: (exec: PendingExec) => void,
  onCheckpoint?: (checkpointBytes: Uint8Array) => void,
): void {
  const msgCase = msg.message.case;
  debugLog("server_message", { msgCase, msg });

  const message = msg.message;
  if (message.case === "interactionUpdate") {
    const update = message.value.message;
    if (update.case === "textDelta") {
      if (update.value.text) onText(update.value.text, false);
    } else if (update.case === "thinkingDelta") {
      if (update.value.text) onText(update.value.text, true);
    } else if (update.case === "tokenDelta") {
      state.outputTokens += update.value.tokens;
    }
  } else if (message.case === "kvServerMessage") {
    handleKvMessage(message.value, blobStore, sendFrame);
  } else if (message.case === "execServerMessage") {
    handleExecMessage(message.value, {
      mcpTools,
      sendFrame,
      onMcpExec,
      log: debugLog,
    });
  } else if (message.case === "conversationCheckpointUpdate") {
    const stateStructure = message.value;
    const td = stateStructure.tokenDetails;
    if (td) {
      if (td.usedTokens) state.totalTokens = td.usedTokens;
      if (td.maxTokens) state.cursorContextWindow = td.maxTokens;
    }
    if (onCheckpoint) {
      onCheckpoint(toBinary(ConversationStateStructureSchema, stateStructure));
    }
  }
}

function sendKvResponse(
  kvMsg: KvServerMessage,
  message: KvClientMessage["message"],
  sendFrame: (data: Uint8Array) => void,
): void {
  const response = create(KvClientMessageSchema, { id: kvMsg.id, message });
  const clientMsg = create(AgentClientMessageSchema, {
    message: { case: "kvClientMessage", value: response },
  });
  sendFrame(frameConnectMessage(toBinary(AgentClientMessageSchema, clientMsg)));
}

function handleKvMessage(
  kvMsg: KvServerMessage,
  blobStore: Map<string, Uint8Array>,
  sendFrame: (data: Uint8Array) => void,
): void {
  const request = kvMsg.message;
  if (request.case === "getBlobArgs") {
    const blobData = blobStore.get(Buffer.from(request.value.blobId).toString("hex"));
    sendKvResponse(
      kvMsg,
      { case: "getBlobResult", value: create(GetBlobResultSchema, blobData ? { blobData } : {}) },
      sendFrame,
    );
  } else if (request.case === "setBlobArgs") {
    const { blobId, blobData } = request.value;
    blobStore.set(Buffer.from(blobId).toString("hex"), blobData);
    sendKvResponse(
      kvMsg,
      { case: "setBlobResult", value: create(SetBlobResultSchema, {}) },
      sendFrame,
    );
  }
}

// ── Key derivation ──

export function derivePiSessionId(
  body: Pick<ChatCompletionRequest, "pi_session_id" | "user">,
): string | undefined {
  const raw = body.pi_session_id ?? body.user;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed ? trimmed : undefined;
}

export function deriveBridgeKeyFromSessionId(sessionId: string): string {
  return createHash("sha256")
    .update(`bridge:${sessionId}`)
    .digest("hex")
    .slice(0, 16);
}

export function deriveConversationKeyFromSessionId(sessionId: string): string {
  return createHash("sha256")
    .update(`conv:${sessionId}`)
    .digest("hex")
    .slice(0, 16);
}

export function deriveBridgeKey(
  messages: OpenAIMessage[],
  sessionId?: string,
): string {
  if (sessionId) return deriveBridgeKeyFromSessionId(sessionId);
  const firstUserMsg = messages.find((m) => m.role === "user");
  const firstUserText = firstUserMsg ? textContent(firstUserMsg.content) : "";
  return createHash("sha256")
    .update(`bridge:${firstUserText.slice(0, 200)}`)
    .digest("hex")
    .slice(0, 16);
}

export function deriveConversationKey(
  messages: OpenAIMessage[],
  sessionId?: string,
): string {
  if (sessionId) return deriveConversationKeyFromSessionId(sessionId);
  const firstUserMsg = messages.find((m) => m.role === "user");
  const firstUserText = firstUserMsg ? textContent(firstUserMsg.content) : "";
  return createHash("sha256")
    .update(`conv:${firstUserText.slice(0, 200)}`)
    .digest("hex")
    .slice(0, 16);
}

export function cleanupSessionState(sessionId?: string): void {
  if (!sessionId) return;
  const bridgeKey = deriveBridgeKeyFromSessionId(sessionId);
  const convKey = deriveConversationKeyFromSessionId(sessionId);
  const active = activeBridges.get(bridgeKey);
  debugLog("session.cleanup", {
    sessionId,
    bridgeKey,
    convKey,
    hasActiveBridge: !!active,
    hadConversation: conversationStates.has(convKey),
  });
  lifecycle.dispose(bridgeKey);
  conversationStates.delete(convKey);
}

export function deterministicConversationId(convKey: string): string {
  const hex = createHash("sha256")
    .update(`cursor-conv-id:${convKey}`)
    .digest("hex")
    .slice(0, 32);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `${(0x8 | (parseInt(hex[16]!, 16) & 0x3)).toString(16)}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
}

// ── Thinking tag filter ──

const THINKING_TAG_NAMES = [
  "think",
  "thinking",
  "reasoning",
  "thought",
  "think_intent",
];
const MAX_THINKING_TAG_LEN = 16;

function createThinkingTagFilter() {
  let buffer = "";
  let inThinking = false;
  return {
    process(text: string) {
      const input = buffer + text;
      buffer = "";
      let content = "";
      let reasoning = "";
      let lastIdx = 0;
      const re = new RegExp(
        `<(/?)(?:${THINKING_TAG_NAMES.join("|")})\\s*>`,
        "gi",
      );
      for (let match = re.exec(input); match !== null; match = re.exec(input)) {
        const before = input.slice(lastIdx, match.index);
        if (inThinking) reasoning += before;
        else content += before;
        inThinking = match[1] !== "/";
        lastIdx = re.lastIndex;
      }
      const rest = input.slice(lastIdx);
      const ltPos = rest.lastIndexOf("<");
      if (
        ltPos >= 0 &&
        rest.length - ltPos < MAX_THINKING_TAG_LEN &&
        /^<\/?[a-z_]*$/i.test(rest.slice(ltPos))
      ) {
        buffer = rest.slice(ltPos);
        const before = rest.slice(0, ltPos);
        if (inThinking) reasoning += before;
        else content += before;
      } else {
        if (inThinking) reasoning += rest;
        else content += rest;
      }
      return { content, reasoning };
    },
    flush() {
      const b = buffer;
      buffer = "";
      if (!b) return { content: "", reasoning: "" };
      return inThinking
        ? { content: "", reasoning: b }
        : { content: b, reasoning: "" };
    },
  };
}

function makeHeartbeatBytes(): Uint8Array {
  const heartbeat = create(AgentClientMessageSchema, {
    message: {
      case: "clientHeartbeat",
      value: create(ClientHeartbeatSchema, {}),
    },
  });
  return frameConnectMessage(toBinary(AgentClientMessageSchema, heartbeat));
}

function computeUsage(state: StreamState) {
  const completion_tokens = state.outputTokens;
  const usedTokens = state.totalTokens || completion_tokens;

  // If Cursor enforces a tighter context window than we inferred, scale
  // total_tokens proportionally so pi's compaction threshold fires before
  // Cursor errors — rather than after.
  //
  // Example: Cursor caps Gemini at 200 k but we registered 1 M.
  //   usedTokens=197k → total_tokens = round(197k × 1M/200k) = 985k
  //   985k > 1M − 16k (reserveTokens) → pi triggers compaction ✓
  let total_tokens = usedTokens;
  const cursorWindow = state.cursorContextWindow;
  const piWindow = state.inferredContextWindow;
  if (cursorWindow > 0 && piWindow > cursorWindow) {
    total_tokens = Math.round(usedTokens * piWindow / cursorWindow);
  }

  const prompt_tokens = Math.max(0, total_tokens - completion_tokens);
  return { prompt_tokens, completion_tokens, total_tokens };
}

function computeUsageFromStored(
  lastTotalTokens: number,
  convKey: string,
  modelId: string,
): { prompt_tokens: number; completion_tokens: number; total_tokens: number } | undefined {
  const totalTokens = lastTotalTokens || conversationStates.get(convKey)?.lastTotalTokens || 0;
  if (totalTokens === 0) return undefined;
  const stored = conversationStates.get(convKey);
  const cursorWindow = stored?.effectiveContextWindow ?? 0;
  const piWindow = inferContextWindow(modelId);
  let total_tokens = totalTokens;
  if (cursorWindow > 0 && piWindow > cursorWindow) {
    total_tokens = Math.round(totalTokens * piWindow / cursorWindow);
  }
  return { prompt_tokens: total_tokens, completion_tokens: 0, total_tokens };
}

function respondWithPendingToolCalls(
  modelId: string,
  pendingExecs: PendingExec[],
  stream: boolean,
  res: ServerResponse,
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number },
): void {
  const completionId = `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 28)}`;
  const created = Math.floor(Date.now() / 1000);
  const toolCalls = pendingExecs.map((exec, index) => ({
    index,
    id: exec.toolCallId,
    type: "function" as const,
    function: { name: exec.toolName, arguments: exec.decodedArgs },
  }));

  if (stream) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "close",
    });
    for (const toolCall of toolCalls) {
      res.write(
        `data: ${JSON.stringify({
          id: completionId,
          object: "chat.completion.chunk",
          created,
          model: modelId,
          choices: [
            {
              index: 0,
              delta: { tool_calls: [toolCall] },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      );
    }
    if (usage) {
      res.write(
        `data: ${JSON.stringify({
          id: completionId,
          object: "chat.completion.chunk",
          created,
          model: modelId,
          choices: [],
          usage,
        })}\n\n`,
      );
    }
    res.write(
      `data: ${JSON.stringify({
        id: completionId,
        object: "chat.completion.chunk",
        created,
        model: modelId,
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      })}\n\n`,
    );
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      id: completionId,
      object: "chat.completion",
      created,
      model: modelId,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: null, tool_calls: toolCalls },
          finish_reason: "tool_calls",
        },
      ],
      usage: usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }),
  );
}

// ── Shared response lifecycle ──
// Both response modes run attempts through these helpers. Output formatting,
// tool policy (pause vs reject) and streaming-only retries stay in each mode.

/** Identity shared by every chunk or body of one completion. */
function newCompletionIdentity(): { completionId: string; created: number } {
  return {
    completionId: `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 28)}`,
    created: Math.floor(Date.now() / 1000),
  };
}

/** Per-request token and tool state, seeded from the stored conversation. */
function createStreamState(convKey: string, modelId: string): StreamState {
  const stored = conversationStates.get(convKey);
  return {
    toolCallIndex: 0,
    pendingExecs: [],
    outputTokens: 0,
    totalTokens: stored?.lastTotalTokens ?? 0,
    cursorContextWindow: stored?.effectiveContextWindow ?? 0,
    inferredContextWindow: inferContextWindow(modelId),
  };
}

/** Calls `onClose` when the client goes away; returns a function that detaches it. */
function watchClientClose(req: IncomingMessage, res: ServerResponse, onClose: () => void): () => void {
  req.on("close", onClose);
  res.on("close", onClose);
  return () => {
    req.removeListener("close", onClose);
    res.removeListener("close", onClose);
  };
}

interface AttemptHandlers {
  isSuperseded: () => boolean;
  /** Read per frame: a streaming retry replaces the blob store. */
  blobStore: () => Map<string, Uint8Array>;
  mcpTools: McpToolDefinition[];
  state: StreamState;
  /** "Stream" or "Non-stream", for the processing-error log. */
  label: string;
  /** Any frame from a current attempt arrived. */
  onFrame?: () => void;
  onText: (text: string, isThinking?: boolean) => void;
  onMcpExec: (exec: PendingExec) => void;
  onCheckpoint: (checkpointBytes: Uint8Array) => void;
  onEnd: (endError: ConnectEndStreamError | null) => void;
}

/**
 * Feeds one attempt's Connect frames to `processServerMessage` and reports its
 * end frame. Data after an HTTP error status and frames from a superseded
 * attempt are ignored.
 */
function attachAttemptFrames(bridge: BridgeHandle, handlers: AttemptHandlers): void {
  const parse = createConnectFrameParser(
    (messageBytes) => {
      if (handlers.isSuperseded()) return;
      handlers.onFrame?.();
      try {
        processServerMessage(
          fromBinary(AgentServerMessageSchema, messageBytes),
          handlers.blobStore(),
          handlers.mcpTools,
          (data) => bridge.write(data),
          handlers.state,
          handlers.onText,
          handlers.onMcpExec,
          handlers.onCheckpoint,
        );
      } catch (err) {
        console.error(
          `[cursor-provider] ${handlers.label} message processing error:`,
          err instanceof Error ? err.message : err,
        );
      }
    },
    (endStreamBytes) => {
      if (handlers.isSuperseded()) return;
      handlers.onFrame?.();
      const endError = parseConnectEndStream(endStreamBytes);
      // A retryable error may still be replayed, so that turn is not finished.
      if (!endError?.retryable) lifecycle.finish(bridge);
      handlers.onEnd(endError);
    },
  );
  bridge.onData((chunk) => {
    if (!chatHttpError(bridge)) parse(chunk);
  });
}

/** Commits the attempt's final checkpoint and token counts when its bridge closes. */
function commitAttemptCheckpoint(
  convKey: string,
  checkpoint: Uint8Array | null,
  blobStore: Map<string, Uint8Array>,
  state: StreamState,
  requestId: string | undefined,
  event: string,
): StoredConversation | undefined {
  const stored = conversationStates.get(convKey);
  if (!stored) return undefined;
  commitConversation(stored, {
    checkpoint, blobStore,
    contextWindow: state.cursorContextWindow, totalTokens: state.totalTokens,
  });
  if (checkpoint) debugLog(event, { requestId, convKey, stored });
  return stored;
}

/**
 * Classifies an attempt that closed without pausing for a tool call; null
 * means a complete response. A clean end frame is complete even if the bridge
 * then exits non-zero, so both modes report the same outcome.
 */
function classifyAttemptFailure(end: {
  httpError: ConnectEndStreamError | null;
  endError: ConnectEndStreamError | null;
  receivedEnd: boolean;
  code: number;
  stderr: StderrData;
}): ConnectEndStreamError | null {
  if (end.httpError) return end.httpError;
  if (end.endError) return end.endError;
  if (end.receivedEnd) return null;
  if (end.code !== 0) {
    return { code: "bridge_terminated", message: classifyBridgeFailure(end.code, end.stderr), retryable: false };
  }
  return prematureEOF;
}

// ── Streaming response ──

function startBridge(accessToken: string, requestBytes: Uint8Array, bridgeKey: string) {
  const staleBridgeKilled = lifecycle.replace(bridgeKey);
  if (staleBridgeKilled) {
    console.error(`[cursor-provider] Stale bridge detected for session ${bridgeKey} — force-killing and replacing`);
  }

  const bridge = bridgeFactory({
    accessToken,
    rpcPath: "/agent.v1.AgentService/Run",
  });
  debugLog("bridge.start_run", { requestBytes, bridgeKey, staleBridgeKilled });
  bridge.write(frameConnectMessage(requestBytes));
  const heartbeatTimer = setInterval(
    () => bridge.write(makeHeartbeatBytes()),
    5_000,
  );
  // Don't hold the event loop open between heartbeats.
  heartbeatTimer.unref();
  lifecycle.register(bridgeKey, bridge, heartbeatTimer);
  return { bridge, heartbeatTimer, staleBridgeKilled };
}

function handleStreamingResponse(
  payload: CursorRequestPayload,
  accessToken: string,
  modelId: string,
  bridgeKey: string,
  convKey: string,
  completedTurns: ParsedTurn[],
  currentTurn: ParsedTurn,
  req: IncomingMessage,
  res: ServerResponse,
  requestId: string,
): void {
  debugLog("stream.start", { requestId, bridgeKey, convKey, modelId });
  const { bridge, heartbeatTimer, staleBridgeKilled } = startBridge(
    accessToken,
    payload.requestBytes,
    bridgeKey,
  );
  writeSSEStream(
    bridge,
    heartbeatTimer,
    payload.blobStore,
    payload.mcpTools,
    modelId,
    bridgeKey,
    convKey,
    completedTurns,
    currentTurn,
    req,
    res,
    requestId,
    staleBridgeKilled,
    accessToken,
  );
}

function sendCancelAction(bridge: BridgeHandle): void {
  debugLog("bridge.cancel_action", {});
  const action = create(ConversationActionSchema, {
    action: { case: "cancelAction", value: create(CancelActionSchema, {}) },
  });
  const clientMessage = create(AgentClientMessageSchema, {
    message: { case: "conversationAction", value: action },
  });
  bridge.write(
    frameConnectMessage(toBinary(AgentClientMessageSchema, clientMessage)),
  );
}

function cleanupBridge(
  bridge: BridgeHandle,
  heartbeatTimer: ReturnType<typeof setInterval>,
  bridgeKey: string,
): void {
  debugLog("bridge.cleanup", { bridgeKey, alive: bridge.alive });
  lifecycle.disconnect(bridgeKey, bridge, heartbeatTimer);
}

function parseRetryLimit(raw?: string): number {
  if (!raw || !/^\d+$/.test(raw)) return 2;
  const limit = Number(raw);
  return Number.isSafeInteger(limit) ? limit : 2;
}

const defaultRetryLimit = parseRetryLimit(process.env.PI_CURSOR_MAX_BRIDGE_RETRIES);

function writeSSEStream(
  initialBridge: BridgeHandle,
  initialHeartbeatTimer: ReturnType<typeof setInterval>,
  initialBlobStore: Map<string, Uint8Array>,
  mcpTools: McpToolDefinition[],
  modelId: string,
  bridgeKey: string,
  convKey: string,
  completedTurns: ParsedTurn[],
  currentTurn: ParsedTurn,
  req: IncomingMessage,
  res: ServerResponse,
  requestId?: string,
  staleBridgeKilled = false,
  accessToken?: string,
  maxRetries = defaultRetryLimit,
): void {
  debugLog("stream.writer_start", {
    requestId,
    bridgeKey,
    convKey,
    modelId,
    completedTurnCount: completedTurns.length,
    currentTurn,
  });
  const { completionId, created } = newCompletionIdentity();

  // Replaced on each retry.
  let activeBridge = initialBridge;
  let activeHeartbeatTimer = initialHeartbeatTimer;
  let blobStore = initialBlobStore;
  let retryCount = 0;
  /** Set when a retryable end frame kills the attempt; reported if no retry follows. */
  let retryableConnectError: ConnectEndStreamError | null = null;

  // Snapshot the checkpoint before this turn so retries replay cleanly
  // without risking a mid-turn checkpoint that includes partial progress.
  const preTurnCheckpoint = (() => {
    const s = conversationStates.get(convKey);
    return s?.checkpoint ? new Uint8Array(s.checkpoint) : null;
  })();

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "close",
  });
  if (staleBridgeKilled) {
    res.write(
      `data: ${JSON.stringify({
        id: completionId,
        object: "chat.completion.chunk",
        created,
        model: modelId,
        choices: [{ index: 0, delta: { content: "\u26a0 A previous request for this session was still running and has been cancelled.\n" }, finish_reason: null }],
      })}\n\n`,
    );
  }

  let closed = false;
  let keepAliveTimer: ReturnType<typeof setInterval> | undefined;
  const sendSSE = (data: Record<string, unknown>) => {
    if (closed) return;
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };
  const sendDone = () => {
    if (closed) return;
    res.write("data: [DONE]\n\n");
  };
  const closeResponse = () => {
    if (closed) return;
    closed = true;
    clearInterval(keepAliveTimer);
    if (stallTimer) clearTimeout(stallTimer);
    res.end();
  };

  const makeChunk = (
    delta: Record<string, unknown>,
    finishReason: string | null = null,
  ) => ({
    id: completionId,
    object: "chat.completion.chunk",
    created,
    model: modelId,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });

  const makeUsageChunk = () => {
    const { prompt_tokens, completion_tokens, total_tokens } =
      computeUsage(state);
    return {
      id: completionId,
      object: "chat.completion.chunk",
      created,
      model: modelId,
      choices: [],
      usage: { prompt_tokens, completion_tokens, total_tokens },
    };
  };

  const state = createStreamState(convKey, modelId);
  let mcpExecReceived = false;
  let cancelled = false;
  let latestCheckpoint: Uint8Array | null = null;

  // Keep the SSE connection alive during the silent blob-fetching phase so
  // pi's request timeout does not fire before the first token arrives.
  keepAliveTimer = setInterval(() => {
    if (!closed) res.write(": ping\n\n");
  }, 15_000);
  keepAliveTimer.unref();

  // Stall detector: kill the bridge if no data arrives from Cursor for too
  // long.  This catches cases where the H2 connection is technically alive
  // but Cursor's server is stuck processing a stale conversation checkpoint.
  // Reset on every incoming Connect frame.
  const STALL_TIMEOUT_MS = parseInt(process.env.PI_CURSOR_BRIDGE_STALL_TIMEOUT_MS ?? "") || 120_000;
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  const resetStallTimer = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      if (cancelled || closed) return;
      debugLog("stream.stall_timeout", { requestId, bridgeKey, convKey, modelId });
      console.error(
        `[cursor-provider] Bridge stalled for ${STALL_TIMEOUT_MS / 1000}s \u2014 killing (${modelId})`,
      );
      cleanupBridge(activeBridge, activeHeartbeatTimer, bridgeKey);
    }, STALL_TIMEOUT_MS);
    stallTimer.unref?.();
  };

  // Detect client disconnect (e.g. user pressed Escape in pi)
  const detachClientClose = watchClientClose(req, res, () => {
    if (cancelled || closed) return;
    debugLog("stream.client_close", { requestId, bridgeKey, convKey });
    cancelled = true;
    cleanupBridge(activeBridge, activeHeartbeatTimer, bridgeKey);
    closeResponse();
  });

  // Wire data/close handlers onto the current activeBridge.  Called once on
  // initial setup and again on each transparent retry.
  function attachToBridge(): void {
    const attempt = activeBridge;
    const superseded = () => attempt !== activeBridge || lifecycle.superseded(bridgeKey, attempt);
    // Each attempt gets a fresh thinking-tag filter so retried output doesn't
    // inherit stale parser state from the dead bridge.
    const tagFilter = createThinkingTagFilter();
    let contentSent = false;
    mcpExecReceived = false;
    resetStallTimer();

    attachAttemptFrames(attempt, {
      isSuperseded: superseded,
      blobStore: () => blobStore,
      mcpTools,
      state,
      label: "Stream",
      onFrame: resetStallTimer,
      onText: (text, isThinking) => {
        if (isThinking) {
          contentSent = true;
          sendSSE(makeChunk({ reasoning_content: text }));
        } else {
          const { content, reasoning } = tagFilter.process(text);
          if (reasoning) {
            contentSent = true;
            sendSSE(makeChunk({ reasoning_content: reasoning }));
          }
          if (content) {
            contentSent = true;
            appendAssistantTextToTurn(currentTurn, content);
            sendSSE(makeChunk({ content }));
          }
        }
      },
      onMcpExec: (exec) => {
        state.pendingExecs.push(exec);
        mcpExecReceived = true;

        const flushed = tagFilter.flush();
        if (flushed.reasoning)
          sendSSE(makeChunk({ reasoning_content: flushed.reasoning }));
        if (flushed.content) {
          appendAssistantTextToTurn(currentTurn, flushed.content);
          sendSSE(makeChunk({ content: flushed.content }));
        }

        currentTurn.steps.push({
          kind: "toolCall",
          toolCallId: exec.toolCallId,
          toolName: exec.toolName,
          arguments: parseToolCallArguments(exec.decodedArgs),
        });

        const toolCallIndex = state.toolCallIndex++;
        sendSSE(
          makeChunk({
            tool_calls: [
              {
                index: toolCallIndex,
                id: exec.toolCallId,
                type: "function",
                function: {
                  name: exec.toolName,
                  arguments: exec.decodedArgs,
                },
              },
            ],
          }),
        );

        lifecycle.pause(bridgeKey, {
          bridge: activeBridge,
          heartbeatTimer: activeHeartbeatTimer,
          blobStore,
          mcpTools,
          pendingExecs: state.pendingExecs,
          currentTurn,
          lastTotalTokens: state.totalTokens,
        });
        debugLog("stream.tool_call_pause", {
          requestId,
          bridgeKey,
          exec,
          pendingExecs: state.pendingExecs,
          currentTurn,
        });

        sendSSE(makeUsageChunk());
        sendSSE(makeChunk({}, "tool_calls"));
        sendDone();
        closeResponse();
      },
      onCheckpoint: (checkpointBytes) => {
        latestCheckpoint = checkpointBytes;
        const stored = conversationStates.get(convKey);
        if (stored) {
          commitConversation(stored, {
            checkpoint: checkpointBytes, blobStore,
            contextWindow: state.cursorContextWindow, totalTokens: state.totalTokens,
          });
        }
        debugLog("stream.checkpoint_buffered", {
          requestId,
          convKey,
          checkpointBytes,
        });
      },
      onEnd: (endError) => {
        clearInterval(activeHeartbeatTimer);
        if (stallTimer) clearTimeout(stallTimer);
        if (endError) {
          if (endError.retryable && !contentSent && !closed && accessToken && retryCount < maxRetries) {
            debugLog("stream.retryable_connect_error", {
              requestId, bridgeKey, convKey, modelId,
              message: endError.message, attempt: retryCount + 1,
            });
            console.error(
              `[cursor-provider] Retryable Cursor error (${modelId}): ${endError.message} — will retry (${retryCount + 1}/${maxRetries})`,
            );
            retryableConnectError = endError;
            bestEffortCleanup("retry.kill", () => activeBridge.proc.kill());
            return;
          }
          console.error(
            `[cursor-provider] Cursor stream error (${modelId}):`,
            endError.message,
          );
          activeBridge.end();
          activeBridge.unref();
          sendSSE(makeUsageChunk());
          sendSSE({ error: { message: endError.message, type: "upstream_error", code: endError.code } });
          sendDone();
          closeResponse();
        } else {
          activeBridge.end();
          activeBridge.unref();
          const flushed = tagFilter.flush();
          if (flushed.reasoning)
            sendSSE(makeChunk({ reasoning_content: flushed.reasoning }));
          if (flushed.content) {
            appendAssistantTextToTurn(currentTurn, flushed.content);
            sendSSE(makeChunk({ content: flushed.content }));
          }
          sendSSE(makeChunk({}, "stop"));
          sendSSE(makeUsageChunk());
          sendDone();
          closeResponse();
        }
      },
    });

    activeBridge.onClose((code) => {
      if (attempt !== activeBridge) return;
      debugLog("stream.bridge_close", {
        requestId,
        bridgeKey,
        convKey,
        code,
        cancelled,
        mcpExecReceived,
        currentTurn,
        latestCheckpoint,
        retryCount,
      });
      lifecycle.closed(bridgeKey, attempt, activeHeartbeatTimer);
      if (stallTimer) clearTimeout(stallTimer);
      if (superseded()) {
        detachClientClose();
        closeResponse();
        return;
      }
      const stored = commitAttemptCheckpoint(convKey, latestCheckpoint, blobStore, state, requestId, "stream.checkpoint_committed");
      if (cancelled) return;

      // ── Transparent retry on bridge failure ──
      // When the bridge dies mid-request (connection killed by LB, TCP
      // timeout, etc.) or Cursor returns a retryable protocol error
      // (internal, unavailable, deadline_exceeded), rebuild the Cursor
      // request and replay on a fresh bridge.  The SSE response stays
      // open — the client sees at most a brief pause.
      const shouldRetry = retryableConnectError !== null || code !== 0;
      if (shouldRetry && !contentSent && !closed && accessToken && retryCount < maxRetries) {
        // Progress can make an attempt eligible for recovery, but is never
        // replay input. A null snapshot means rebuild from completed turns.
        if (stored && (preTurnCheckpoint || stored.checkpoint || retryableConnectError)) {
          retryCount++;
          const wasConnectError = retryableConnectError !== null;
          retryableConnectError = null;
          debugLog("stream.retry", {
            requestId,
            bridgeKey,
            convKey,
            attempt: retryCount,
            maxRetries,
            connectError: wasConnectError,
          });
          console.error(
            `[cursor-provider] ${wasConnectError ? "Retryable Cursor error" : `Bridge died (exit ${code})`}, retry ${retryCount}/${maxRetries} (${modelId})`,
          );

          // Reset per-attempt stream state; keep cumulative token counts.
          state.pendingExecs = [];
          latestCheckpoint = null;

          const retryPayload = buildCursorRequest(
            modelId,
            stored.systemPrompt || "You are a helpful assistant.",
            currentTurn.userText,
            completedTurns,
            stored.conversationId,
            preTurnCheckpoint,
            blobStore,
            currentTurn.images,
          );
          // Rebuilt history can reference new turn and selected-context blobs.
          blobStore = retryPayload.blobStore;

          const { bridge: newBridge, heartbeatTimer: newTimer } = startBridge(
            accessToken,
            retryPayload.requestBytes,
            bridgeKey,
          );
          activeBridge = newBridge;
          activeHeartbeatTimer = newTimer;

          // The client-close handler reads activeBridge, so it already targets the new attempt.
          attachToBridge();
          return;
        }
      }

      detachClientClose();

      if (!mcpExecReceived) {
        if (closed) return; // A complete end frame has already finished this response.
        const failure = classifyAttemptFailure({
          httpError: chatHttpError(attempt), endError: retryableConnectError,
          receivedEnd: false, code, stderr: attempt.getStderr(),
        });
        if (failure?.code === "bridge_terminated") {
          console.error(
            `[cursor-provider] Bridge exited (code ${code}) before receiving response (${modelId})`,
          );
        }
        const { message, code: errorCode } = failure ?? prematureEOF;
        sendSSE(makeUsageChunk());
        sendSSE({ error: { message, type: "upstream_error", code: errorCode } });
        sendDone();
        closeResponse();
      } else if (code === 0) {
        closeResponse();
      } else {
        sendSSE(makeUsageChunk());
        sendSSE({ error: { message: "Bridge connection lost", type: "upstream_error", code: "bridge_connection_lost" } });
        sendDone();
        closeResponse();
      }
    });
  }

  attachToBridge();
}

export function writeSSEStreamForTests(args: {
  bridge: BridgeHandle;
  heartbeatTimer: ReturnType<typeof setInterval>;
  blobStore?: Map<string, Uint8Array>;
  mcpTools?: McpToolDefinition[];
  modelId: string;
  bridgeKey: string;
  convKey: string;
  completedTurns: ParsedTurn[];
  currentTurn: ParsedTurn;
  req: IncomingMessage;
  res: ServerResponse;
  requestId?: string;
  accessToken?: string;
  retryLimit?: string;
}): void {
  writeSSEStream(
    args.bridge,
    args.heartbeatTimer,
    args.blobStore ?? new Map(),
    args.mcpTools ?? [],
    args.modelId,
    args.bridgeKey,
    args.convKey,
    args.completedTurns,
    args.currentTurn,
    args.req,
    args.res,
    args.requestId,
    false,
    args.accessToken,
    parseRetryLimit(args.retryLimit),
  );
}

// ── Tool result resume ──

async function handleToolResultResume(
  active: ActiveBridge,
  toolResults: ToolResultInfo[],
  modelId: string,
  bridgeKey: string,
  convKey: string,
  completedTurns: ParsedTurn[],
  req: IncomingMessage,
  res: ServerResponse,
  stream: boolean,
  requestId?: string,
): Promise<void> {
  const {
    bridge,
    heartbeatTimer,
    blobStore,
    mcpTools,
    pendingExecs,
    currentTurn,
  } = active;
  debugLog("tool_resume.start", {
    requestId,
    bridgeKey,
    convKey,
    toolResults,
    pendingExecs,
    currentTurn,
  });

  for (const result of toolResults) {
    const turnToolStep = currentTurn.steps.find(
      (step): step is ParsedToolCallStep =>
        step.kind === "toolCall" && step.toolCallId === result.toolCallId,
    );
    if (turnToolStep) {
      turnToolStep.result = { content: result.content, isError: false };
    }
  }

  const turnResults = getTurnToolCallResults(currentTurn);
  const unresolvedExecs = pendingExecs.filter(
    (exec) => !turnResults.has(exec.toolCallId),
  );
  if (unresolvedExecs.length > 0) {
    lifecycle.pause(bridgeKey, {
      bridge,
      heartbeatTimer,
      blobStore,
      mcpTools,
      pendingExecs,
      currentTurn,
      lastTotalTokens: active.lastTotalTokens,
    });
    debugLog("tool_resume.partial_wait", {
      requestId,
      bridgeKey,
      unresolvedExecs,
      currentTurn,
    });
    respondWithPendingToolCalls(modelId, unresolvedExecs, stream, res, computeUsageFromStored(active.lastTotalTokens, convKey, modelId));
    return;
  }

  for (const exec of pendingExecs) {
    const result = turnResults.get(exec.toolCallId);
    if (!result) continue;
    bridge.write(mcpToolResultFrame(exec, result.content));
    debugLog("tool_resume.sent_result", { requestId, exec, result });
  }

  if (!stream) {
    return writeBufferedResponse(active, modelId, bridgeKey, convKey, completedTurns, currentTurn, req, res, requestId);
  }

  // Never supply replay credentials here: a fresh Run cannot reproduce the
  // tool results already delivered to this bridge and may repeat side effects.
  writeSSEStream(
    bridge,
    heartbeatTimer,
    blobStore,
    mcpTools,
    modelId,
    bridgeKey,
    convKey,
    completedTurns,
    currentTurn,
    req,
    res,
    requestId,
  );
}

// ── Non-streaming response ──

async function writeBufferedResponse(
  payload: Pick<ActiveBridge, "bridge" | "heartbeatTimer" | "blobStore" | "mcpTools">,
  modelId: string,
  bridgeKey: string,
  convKey: string,
  completedTurns: ParsedTurn[],
  currentTurn: ParsedTurn,
  req: IncomingMessage,
  res: ServerResponse,
  requestId?: string,
): Promise<void> {
  const { bridge, heartbeatTimer } = payload;
  debugLog("nonstream.start", {
    requestId,
    bridgeKey,
    convKey,
    modelId,
    currentTurn,
    completedTurnCount: completedTurns.length,
  });
  const { completionId, created } = newCompletionIdentity();

  let cancelled = false;

  const detachClientClose = watchClientClose(req, res, () => {
    if (cancelled) return;
    debugLog("nonstream.client_close", { requestId, convKey });
    cancelled = true;
    lifecycle.interrupt(bridge, heartbeatTimer);
  });
  const state = createStreamState(convKey, modelId);
  const tagFilter = createThinkingTagFilter();
  let fullText = "";
  let receivedEnd = false;
  let endError: ConnectEndStreamError | null = null;
  let latestCheckpoint: Uint8Array | null = null;

  return new Promise((resolve) => {
    attachAttemptFrames(bridge, {
      isSuperseded: () => lifecycle.superseded(bridgeKey, bridge),
      blobStore: () => payload.blobStore,
      mcpTools: payload.mcpTools,
      state,
      label: "Non-stream",
      onText: (text, isThinking) => {
        if (isThinking) return;
        const { content } = tagFilter.process(text);
        fullText += content;
        appendAssistantTextToTurn(currentTurn, content);
      },
      onMcpExec: (exec) => {
        // Non-streaming mode cannot pause for tool calls. Reject each
        // exec request immediately so Cursor can complete the turn.
        bridge.write(mcpToolErrorFrame(exec, "Tool calls not supported in non-streaming mode"));
        debugLog("nonstream.exec_rejected", { requestId, exec });
      },
      onCheckpoint: (checkpointBytes) => {
        latestCheckpoint = checkpointBytes;
        const stored = conversationStates.get(convKey);
        // Tokens are committed at close for buffered responses.
        if (stored) commitConversation(stored, { checkpoint: checkpointBytes, blobStore: payload.blobStore });
        debugLog("nonstream.checkpoint_buffered", {
          requestId,
          convKey,
          checkpointBytes,
        });
      },
      onEnd: (error) => {
        receivedEnd = true;
        clearInterval(heartbeatTimer);
        bridge.end();
        bridge.unref();
        if (error) {
          console.error(
            `[cursor-provider] Cursor non-stream error (${modelId}):`,
            error.message,
          );
          endError = error;
        }
      },
    });

    bridge.onClose((code) => {
      debugLog("nonstream.bridge_close", {
        requestId,
        bridgeKey,
        convKey,
        code,
        cancelled,
        nonStreamError: endError?.message,
        currentTurn,
        latestCheckpoint,
      });
      lifecycle.closed(bridgeKey, bridge, heartbeatTimer);
      detachClientClose();
      if (lifecycle.superseded(bridgeKey, bridge)) {
        if (!res.writableEnded && !res.destroyed) res.end();
        resolve();
        return;
      }
      commitAttemptCheckpoint(convKey, latestCheckpoint, payload.blobStore, state, requestId, "nonstream.checkpoint_committed");

      if (cancelled) {
        if (!res.headersSent) {
          res.writeHead(499, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                message: "Client closed request",
                type: "aborted",
                code: "client_closed",
              },
            }),
          );
        }
        resolve();
        return;
      }

      const failure = classifyAttemptFailure({
        httpError: chatHttpError(bridge), endError, receivedEnd, code, stderr: bridge.getStderr(),
      });
      if (failure) {
        if (failure.code === "bridge_terminated") {
          console.error(
            `[cursor-provider] Bridge exited (code ${code}) before non-stream response (${modelId})`,
          );
        }
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message: failure.message,
              type: "upstream_error",
              code: failure.code,
            },
          }),
        );
        resolve();
        return;
      }

      const flushed = tagFilter.flush();
      fullText += flushed.content;
      appendAssistantTextToTurn(currentTurn, flushed.content);
      const usage = computeUsage(state);

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: completionId,
          object: "chat.completion",
          created,
          model: modelId,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: fullText },
              finish_reason: "stop",
            },
          ],
          usage,
        }),
      );
      resolve();
    });
  });
}
