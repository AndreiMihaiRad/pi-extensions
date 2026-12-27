/**
 * Cursor Provider Extension for pi
 *
 * Provides access to Cursor models (Claude, GPT, Gemini, etc.) via:
 * 1. Browser-based PKCE OAuth login to Cursor
 * 2. Local proxy translating OpenAI format → Cursor gRPC protocol
 *
 * Usage:
 *   /login cursor    — authenticate via browser
 *   /model           — select any Cursor model
 *
 * Based on https://github.com/ephraimduncan/opencode-cursor by Ephraim Duncan.
 */

import { setModelRouting } from "./model-ids.js";
import { FALLBACK_MODELS, modelConfig, processModels, type ProcessedModel } from "./model-catalog.js";
export {
  buildThinkingLevelMap,
  estimateModelCost,
  FALLBACK_MODELS,
  modelConfig,
  processModels,
  supportsReasoningModelId,
} from "./model-catalog.js";
export { buildEffortMap, parseModelId, type ParsedModelId } from "./model-ids.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type {
  OAuthCredentials,
  OAuthLoginCallbacks,
} from "@earendil-works/pi-ai";
import { createDebugLogger } from "./secure-log.js";
import {
  generateCursorAuthParams,
  getTokenExpiry,
  pollCursorAuth,
  refreshCursorToken,
} from "./auth.js";
import {
  cleanupSessionState,
  getCursorModels,
  getProxyAuthToken,
  loadCachedModels,
  startProxy,
  stopProxy,
  type CursorModel,
} from "./proxy.js";

const extensionDebugLog = createDebugLogger({
  fileEnv: "PI_CURSOR_PROVIDER_EXTENSION_DEBUG_FILE",
  filePrefix: "pi-cursor-provider-extension-debug",
  scope: "extension",
  failureMessage: "[pi-cursor-provider] Cannot safely write extension debug log",
});

function truncateDebugValue(value: string, max = 240): string {
  return value.length > max
    ? `${value.slice(0, max)}…<truncated ${value.length - max} chars>`
    : value;
}

function summarizeContent(content: unknown): unknown {
  if (typeof content === "string") return truncateDebugValue(content);
  if (!Array.isArray(content)) return content;
  return content.map((block) => {
    if (!block || typeof block !== "object") return block;
    const typed = block as Record<string, unknown>;
    switch (typed.type) {
      case "text":
        return {
          type: "text",
          text: truncateDebugValue(String(typed.text ?? "")),
        };
      case "thinking":
        return {
          type: "thinking",
          thinking: truncateDebugValue(String(typed.thinking ?? "")),
        };
      case "toolCall":
        return {
          type: "toolCall",
          id: typed.id,
          name: typed.name,
          arguments: typed.arguments,
        };
      case "image":
        return {
          type: "image",
          mimeType: typed.mimeType,
          data: `<redacted base64 ${String(typed.data ?? "").length} chars>`,
        };
      default:
        return typed;
    }
  });
}

function summarizeMessage(message: unknown): unknown {
  if (!message || typeof message !== "object") return message;
  const typed = message as Record<string, unknown>;
  return {
    role: typed.role,
    stopReason: typed.stopReason,
    toolCallId: typed.toolCallId,
    toolName: typed.toolName,
    isError: typed.isError,
    errorMessage: typed.errorMessage,
    content: summarizeContent(typed.content),
  };
}

function summarizeBranchTail(
  ctx: {
    sessionManager?: {
      getBranch?: () => unknown[];
      getLeafId?: () => string | null;
      getSessionId?: () => string;
    };
  },
  limit = 6,
): unknown {
  try {
    const branch = ctx.sessionManager?.getBranch?.();
    if (!Array.isArray(branch)) return undefined;
    return {
      sessionId: ctx.sessionManager?.getSessionId?.(),
      leafId: ctx.sessionManager?.getLeafId?.(),
      size: branch.length,
      tail: branch.slice(-limit).map((entry) => {
        if (!entry || typeof entry !== "object") return entry;
        const typed = entry as Record<string, unknown>;
        return {
          type: typed.type,
          id: typed.id,
          parentId: typed.parentId,
          customType: typed.customType,
          message: summarizeMessage(typed.message),
        };
      }),
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function summarizeProviderPayload(payload: unknown): unknown {
  if (!payload || typeof payload !== "object") return payload;
  const typed = payload as Record<string, unknown>;
  const messages = Array.isArray(typed.messages)
    ? typed.messages.map((message) => summarizeMessage(message)).slice(-8)
    : undefined;
  return {
    model: typed.model,
    stream: typed.stream,
    pi_session_id: typed.pi_session_id,
    messageCount: Array.isArray(typed.messages)
      ? typed.messages.length
      : undefined,
    messages,
    toolCount: Array.isArray(typed.tools) ? typed.tools.length : undefined,
  };
}

function debugExtensionLog(
  event: string,
  data?: Record<string, unknown>,
): void {
  extensionDebugLog.write(event, () => data);
}

// ── Extension ──

export function registerSessionLifecycleCleanup(pi: ExtensionAPI): void {
  const cleanupCurrentSession = (
    _event: unknown,
    ctx: {
      sessionManager: { getSessionId(): string; getLeafId?: () => string | null };
    },
  ) => {
    debugExtensionLog("session.cleanup_hook", {
      sessionId: ctx.sessionManager.getSessionId(),
      leafId: ctx.sessionManager.getLeafId?.(),
    });
    cleanupSessionState(ctx.sessionManager.getSessionId());
  };

  pi.on("session_before_switch", cleanupCurrentSession);
  pi.on("session_before_fork", cleanupCurrentSession);
  pi.on("session_before_tree", cleanupCurrentSession);
  pi.on("session_shutdown", cleanupCurrentSession);

  // After pi compacts its message list, keep the checkpoint intact.
  // The checkpoint is the only thing that gives Cursor memory of prior turns;
  // clearing it forces a rebuild from turns, which Cursor's server silently
  // ignores (it doesn't fetch turn blobs from a synthetic state).  The
  // checkpoint already reflects the full server-side conversation and remains
  // valid regardless of what pi compacted locally.
  pi.on("session_compact", (_event, ctx) => {
    debugExtensionLog("session.post_compact_noop", {
      sessionId: ctx.sessionManager.getSessionId(),
    });
  });
}

function registerExtensionDebugHooks(pi: ExtensionAPI) {
  if (!extensionDebugLog.enabled()) return;

  pi.on("message_start", async (event, ctx) => {
    if (ctx.model?.provider !== "cursor") return;
    debugExtensionLog("message.start", {
      sessionId: ctx.sessionManager.getSessionId(),
      leafId: ctx.sessionManager.getLeafId?.(),
      model: ctx.model?.id,
      message: summarizeMessage((event as { message?: unknown }).message),
    });
  });

  pi.on("message_update", async (event, ctx) => {
    if (ctx.model?.provider !== "cursor") return;
    const typedEvent = event as {
      message?: unknown;
      assistantMessageEvent?: Record<string, unknown>;
    };
    debugExtensionLog("message.update", {
      sessionId: ctx.sessionManager.getSessionId(),
      leafId: ctx.sessionManager.getLeafId?.(),
      model: ctx.model?.id,
      assistantMessageEvent: typedEvent.assistantMessageEvent
        ? {
            type: typedEvent.assistantMessageEvent.type,
            delta: truncateDebugValue(
              String(
                (typedEvent.assistantMessageEvent as Record<string, unknown>)
                  .delta ??
                  (typedEvent.assistantMessageEvent as Record<string, unknown>)
                    .content ??
                  "",
              ),
            ),
          }
        : undefined,
      message: summarizeMessage(typedEvent.message),
    });
  });

  pi.on("message_end", async (event, ctx) => {
    if (ctx.model?.provider !== "cursor") return;
    debugExtensionLog("message.end", {
      sessionId: ctx.sessionManager.getSessionId(),
      leafId: ctx.sessionManager.getLeafId?.(),
      model: ctx.model?.id,
      message: summarizeMessage((event as { message?: unknown }).message),
      branch: summarizeBranchTail(ctx),
    });
  });

  pi.on("context", async (event, ctx) => {
    if (ctx.model?.provider !== "cursor") return;
    const typedEvent = event as { messages?: unknown[] };
    debugExtensionLog("context", {
      sessionId: ctx.sessionManager.getSessionId(),
      leafId: ctx.sessionManager.getLeafId?.(),
      model: ctx.model?.id,
      messageCount: Array.isArray(typedEvent.messages)
        ? typedEvent.messages.length
        : undefined,
      messages: Array.isArray(typedEvent.messages)
        ? typedEvent.messages
            .slice(-8)
            .map((message) => summarizeMessage(message))
        : undefined,
      branch: summarizeBranchTail(ctx),
    });
  });

  pi.on("turn_end", async (event, ctx) => {
    if (ctx.model?.provider !== "cursor") return;
    const typedEvent = event as {
      turnIndex?: number;
      message?: unknown;
      toolResults?: unknown[];
    };
    debugExtensionLog("turn.end", {
      sessionId: ctx.sessionManager.getSessionId(),
      leafId: ctx.sessionManager.getLeafId?.(),
      model: ctx.model?.id,
      turnIndex: typedEvent.turnIndex,
      message: summarizeMessage(typedEvent.message),
      toolResults: Array.isArray(typedEvent.toolResults)
        ? typedEvent.toolResults.map((message) => summarizeMessage(message))
        : undefined,
      branch: summarizeBranchTail(ctx),
    });
  });

  debugExtensionLog("extension.debug_hooks_registered", {
    logFile: extensionDebugLog.path(),
  });
}

export default async function (pi: ExtensionAPI): Promise<void> {
  // Updated by login, refresh and getApiKey; read by the proxy per request.
  let currentToken = "";
  let stopped = false;
  function assertRunning(): void {
    if (stopped) throw new Error("Cursor provider has shut down");
  }

  // Binding the port needs no credentials; requests fail until a token is set.
  const proxyReady = startProxy(async () => {
    if (!currentToken)
      throw new Error("Not logged in to Cursor. Run /login cursor");
    return currentToken;
  });

  const skipDedup = !!process.env.PI_CURSOR_RAW_MODELS;

  registerSessionLifecycleCleanup(pi);
  pi.on("session_shutdown", () => {
    stopped = true;
    currentToken = "";
    stopProxy();
  });
  registerExtensionDebugHooks(pi);
  debugExtensionLog("extension.start", {
    debugLogFile: extensionDebugLog.enabled()
      ? extensionDebugLog.path()
      : undefined,
  });

  pi.on("before_provider_request", (event, ctx) => {
    const payload = event.payload as Record<string, unknown> | undefined;
    if (payload && ctx.model?.provider === "cursor") {
      payload.pi_session_id = ctx.sessionManager.getSessionId();
      debugExtensionLog("before_provider_request", {
        sessionId: ctx.sessionManager.getSessionId(),
        leafId: ctx.sessionManager.getLeafId?.(),
        model: ctx.model?.id,
        payload: summarizeProviderPayload(payload),
        branch: summarizeBranchTail(ctx),
      });
    }
    return payload;
  });

  // Register before Pi resolves enabledModels. The last discovered catalog is
  // preferred over the bundled snapshot so newer models are not dropped.
  const port = await proxyReady;
  register(pi, port, loadCachedModels() ?? FALLBACK_MODELS);

  // Discovery only happens on OAuth login/refresh, which may not fire when a
  // stored token is still valid. Trigger it once as soon as we have a token so
  // the model list refreshes every session, not just on auth changes.
  let startupDiscoveryDone = false;
  async function ensureStartupDiscovery(token: string): Promise<void> {
    if (stopped || startupDiscoveryDone || !token) return;
    startupDiscoveryDone = true;
    try {
      const discovered = await getCursorModels(token);
      if (discovered.length > 0) register(pi, await proxyReady, discovered);
    } catch {
      startupDiscoveryDone = false;
    }
  }

  function register(pi: ExtensionAPI, port: number, rawModels: CursorModel[]) {
    if (stopped) return;
    const baseUrl = `http://127.0.0.1:${port}/v1`;
    const processed = skipDedup
      ? rawModels.map(
          (m) => ({ ...m, supportsEffort: false }) as ProcessedModel,
        )
      : processModels(rawModels);

    setModelRouting(rawModels);
    pi.registerProvider("cursor", {
      baseUrl,
      api: "openai-completions",
      models: processed.map(modelConfig),
      oauth: {
        name: "Cursor",

        async login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
          assertRunning();
          const { verifier, uuid, loginUrl } = await generateCursorAuthParams();
          assertRunning();
          callbacks.onAuth({ url: loginUrl });
          const { accessToken, refreshToken } = await pollCursorAuth(
            uuid,
            verifier,
          );
          assertRunning();
          currentToken = accessToken;

          const realPort = await proxyReady;
          assertRunning();
          const discovered = await getCursorModels(accessToken);
          assertRunning();
          if (discovered.length > 0) register(pi, realPort, discovered);

          return {
            refresh: refreshToken,
            access: accessToken,
            expires: getTokenExpiry(accessToken),
          };
        },

        async refreshToken(
          credentials: OAuthCredentials,
        ): Promise<OAuthCredentials> {
          assertRunning();
          const refreshed = await refreshCursorToken(credentials.refresh);
          assertRunning();
          currentToken = refreshed.access;

          const realPort = await proxyReady;
          assertRunning();
          const discovered = await getCursorModels(refreshed.access);
          assertRunning();
          if (discovered.length > 0) register(pi, realPort, discovered);

          return refreshed;
        },

        getApiKey(credentials: OAuthCredentials): string {
          assertRunning();
          currentToken = credentials.access;
          void ensureStartupDiscovery(credentials.access);
          return getProxyAuthToken();
        },
      },
    });
  }
}
