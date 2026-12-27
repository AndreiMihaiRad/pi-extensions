/**
 * pi-visuals — draws `viz` blocks inline and adds `/visuals`, a viewer for the context estimate,
 * Bash output, recorded edits, diagrams and subagent runs.
 *
 * Display only: it observes events and reads the session, and never changes tools, messages or
 * model context. Cosmetic failures are swallowed so that they cannot break a turn.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { AgentRuns } from "./agents.ts";
import { collectChanges, editPatch, ObservedEdits, toEdit } from "./changes.ts";
import { describeUsage } from "./context.ts";
import { collectDiagrams } from "./diagrams.ts";
import { renderVizFences } from "./fences.ts";
import { CheckRuns } from "./runs.ts";
import { type OpenPane, openPane } from "./viewer.ts";
import { AgentsView, ChangesView, ChecksView, ContextView, DiagramsView } from "./views.ts";

const VIEWS = ["context", "checks", "changes", "diagrams", "agents"] as const;
const COALESCE_MS = 250;
const REPLY_TIMEOUT_MS = 5000;

interface Session {
  runs: CheckRuns;
  edits: ObservedEdits;
  agents: AgentRuns;
  pane: OpenPane | undefined;
  /** Undoes subscriptions and timers. */
  cleanup: Set<() => void>;
}

const isSubagentTool = (name: string): boolean => name === "subagent" || name === "subagent_workflow";

function guarded(work: () => void): void {
  try {
    work();
  } catch {
    /* cosmetic */
  }
}

export default function visuals(pi: ExtensionAPI): void {
  let session: Session | undefined;

  const stop = (): void => {
    const old = session;
    session = undefined;
    if (!old) return;
    guarded(() => old.pane?.close());
    for (const undo of old.cleanup) guarded(undo);
    old.cleanup.clear();
  };

  /** Runs `work` once per interval at most, however often it is asked. */
  const coalesced = (owner: Session, work: () => void): (() => void) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = (): void => clearTimeout(timer);
    owner.cleanup.add(cancel);
    return () => {
      if (timer !== undefined || session !== owner) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (session === owner) guarded(work);
      }, COALESCE_MS);
      timer.unref?.();
    };
  };

  let refreshPane = (): void => {};

  /** pi-subagents reports live activity only through its status RPC. Without it, nothing answers. */
  const requestAgentStatus = (owner: Session): void => {
    const requestId = crypto.randomUUID();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const undo = (): void => {
      clearTimeout(timer);
      unsubscribe();
      owner.cleanup.delete(undo);
    };
    const unsubscribe = pi.events.on(`subagents:rpc:v1:reply:${requestId}`, (reply) => {
      undo();
      guarded(() => {
        owner.agents.snapshot((reply as { data?: { asyncSnapshot?: unknown } } | undefined)?.data?.asyncSnapshot);
        refreshPane();
      });
    });
    owner.cleanup.add(undo);
    timer = setTimeout(undo, REPLY_TIMEOUT_MS);
    timer.unref?.();
    pi.events.emit("subagents:rpc:v1:request", { version: 1, requestId, method: "status", source: { extension: "pi-visuals" } });
  };

  const observeAgents = (owner: Session): void => {
    const poll = coalesced(owner, () => requestAgentStatus(owner));
    const { agents } = owner;
    const handlers: Record<string, (payload: unknown) => void> = {
      "subagent:async-started": (payload) => agents.asyncStarted(payload, Date.now()),
      "subagent:async-complete": (payload) => agents.asyncComplete(payload, Date.now()),
      "subagent:child-status": (payload) => agents.childStatus(payload),
      "subagent:jobs-changed": () => {},
      "task:subagent:lifecycle": (payload) => agents.foreground(payload, Date.now()),
    };
    for (const [name, handler] of Object.entries(handlers)) {
      const unsubscribe = pi.events.on(name, (payload) => {
        guarded(() => {
          handler(payload);
          poll();
          refreshPane();
        });
      });
      owner.cleanup.add(unsubscribe);
    }
  };

  pi.on("session_start", (_event, ctx) => {
    stop();
    if (ctx.mode !== "tui") return;
    const owner: Session = {
      runs: new CheckRuns(),
      edits: new ObservedEdits(),
      agents: new AgentRuns(),
      pane: undefined,
      cleanup: new Set(),
    };
    session = owner;
    refreshPane = coalesced(owner, () => owner.pane?.refresh());
    guarded(() => observeAgents(owner));
  });

  pi.on("session_shutdown", stop);
  pi.on("session_tree", () => refreshPane());
  pi.on("turn_end", () => refreshPane());
  pi.on("agent_settled", () => refreshPane());

  pi.on("tool_execution_start", (event) => {
    guarded(() => {
      session?.edits.started(event.toolCallId, event.parentToolCallId);
      if (isSubagentTool(event.toolName)) session?.agents.callStarted(event.toolCallId, Date.now());
      if (event.toolName !== "bash") return;
      session?.runs.start(event.toolCallId, String(event.args?.command ?? ""), Date.now(), event.parentToolCallId);
      refreshPane();
    });
  });

  pi.on("tool_execution_update", (event) => {
    guarded(() => {
      if (event.toolName === "bash") session?.runs.update(event.toolCallId, event.partialResult);
      else if (isSubagentTool(event.toolName)) session?.agents.progress(event.partialResult?.details);
      else return;
      refreshPane();
    });
  });

  pi.on("tool_result", (event) => {
    guarded(() => {
      if (event.toolName === "bash") session?.runs.result(event.toolCallId, event.structuredContent);
      const patch = editPatch(event.toolName, event.isError, event.details);
      const path = event.input.path;
      if (patch !== undefined && typeof path === "string") {
        session?.edits.finished(event.toolCallId, event.parentToolCallId, toEdit(path, patch));
      }
    });
  });

  pi.on("tool_execution_end", (event) => {
    guarded(() => {
      if (event.toolName === "bash") session?.runs.end(event.toolCallId, event);
      else if (isSubagentTool(event.toolName)) session?.agents.results(event.result?.details);
      else return;
      refreshPane();
    });
  });

  const open = async (ctx: ExtensionContext, view: string): Promise<void> => {
    const owner = session;
    if (!owner) return;
    owner.pane?.close();
    const runs = () => owner.runs.list();
    const changes = () => collectChanges(ctx.sessionManager.getBranch(), owner.edits, ctx.cwd);
    const diagrams = () => collectDiagrams(ctx.sessionManager.getBranch());
    const agents = () => owner.agents.list();
    const { pane, closed } = openPane(
      ctx,
      [
        new ContextView(() => ({
          usage: describeUsage(ctx.getContextUsage()),
          runs: runs(),
          changes: changes(),
          diagrams: diagrams(),
          agents: agents(),
        })),
        new ChecksView(runs),
        new ChangesView(changes),
        new DiagramsView(diagrams),
        new AgentsView(agents),
      ],
      view,
    );
    owner.pane = pane;
    guarded(() => requestAgentStatus(owner));
    try {
      await closed;
    } finally {
      if (owner.pane === pane) owner.pane = undefined;
    }
  };

  pi.registerCommand("visuals", {
    description: `Open the visuals viewer: [${VIEWS.join("|")}]`,
    getArgumentCompletions: (prefix) => {
      const typed = prefix.trim();
      // Offering a finished word would make Enter complete it again instead of running the command.
      const items = VIEWS.filter((view) => view !== typed && view.startsWith(typed)).map((view) => ({ value: view, label: view }));
      return items.length > 0 ? items : null;
    },
    handler: async (args, ctx) => {
      const view = args.trim().toLowerCase() || "context";
      if (!(VIEWS as readonly string[]).includes(view)) {
        if (ctx.hasUI) ctx.ui.notify(`Usage: /visuals [${VIEWS.join("|")}]`, "warning");
      } else if (ctx.mode === "tui") {
        await open(ctx, view);
      } else if (ctx.hasUI) {
        // RPC clients cannot show the viewer, but the estimate is plain text.
        const usage = describeUsage(ctx.getContextUsage());
        if (view === "context") ctx.ui.notify(usage.text, usage.high ? "warning" : "info");
        else ctx.ui.notify(`/visuals ${view} needs Pi's terminal interface`, "warning");
      }
    },
  });

  pi.registerMarkdownTransformer(
    (markdown, { isStreaming, availableWidth }) => {
      if (isStreaming) return markdown;
      const indent = pi.getSettings().markdown?.codeBlockIndent ?? "  ";
      return renderVizFences(markdown, availableWidth - visibleWidth(indent));
    },
    { messageTypes: ["assistant"] },
  );
}
