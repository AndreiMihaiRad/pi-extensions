type Heartbeat = ReturnType<typeof setInterval>;
interface ChildBridge {
  readonly alive: boolean;
  end(): void;
  proc: { kill(): boolean };
}

/** Own resources by child identity, never just by a reusable session key. */
export class BridgeLifecycle<B extends ChildBridge, P extends { bridge: B; heartbeatTimer: Heartbeat }> {
  readonly running = new Map<string, B>();
  readonly paused = new Map<string, P>();
  private readonly heartbeats = new Map<B, Heartbeat>();
  private readonly deadlines = new Map<B, ReturnType<typeof setTimeout>>();
  // A detached child may recover a checkpoint only until the next run or cleanup.
  private readonly recovering = new Map<string, B>();
  private readonly disposed = new WeakSet<B>();
  private readonly ending = new WeakSet<B>();
  private readonly finished = new WeakSet<B>();

  private readonly cancel: (bridge: B) => void;
  private readonly cleanup: (operation: string, fn: () => void) => void;

  constructor(cancel: (bridge: B) => void, cleanup: (operation: string, fn: () => void) => void) {
    this.cancel = cancel;
    this.cleanup = cleanup;
  }

  register(key: string, bridge: B, heartbeat: Heartbeat): void {
    this.running.set(key, bridge);
    this.heartbeats.set(bridge, heartbeat);
  }

  /** Park a running bridge for a tool result; stale attempts cannot pause. */
  pause(key: string, entry: P): boolean {
    if (this.ending.has(entry.bridge) || this.superseded(key, entry.bridge)) return false;
    this.paused.set(key, entry);
    return true;
  }

  /** Transfer a paused turn to its resume request; timers stay with the bridge. */
  claimPaused(key: string): P | undefined {
    const entry = this.paused.get(key);
    this.paused.delete(key);
    return entry;
  }

  superseded(key: string, bridge: B): boolean {
    const owner = this.running.get(key);
    return this.disposed.has(bridge) || (owner !== undefined && owner !== bridge);
  }

  private release(key: string, bridge: B): void {
    if (this.running.get(key) === bridge) this.running.delete(key);
    const paused = this.paused.get(key);
    if (paused?.bridge === bridge) {
      clearInterval(paused.heartbeatTimer);
      this.paused.delete(key);
    }
    clearInterval(this.heartbeats.get(bridge));
    this.heartbeats.delete(bridge);
  }

  private retireRecovery(key: string): void {
    const bridge = this.recovering.get(key);
    if (!bridge) return;
    this.disposed.add(bridge);
    this.recovering.delete(key);
  }

  closed(key: string, bridge: B, heartbeat: Heartbeat): void {
    if (this.recovering.get(key) === bridge) this.recovering.delete(key);
    clearInterval(heartbeat);
    this.release(key, bridge);
    clearTimeout(this.deadlines.get(bridge));
    this.deadlines.delete(bridge);
  }

  /** The bridge delivered its Connect end frame; only its child exit is pending. */
  finish(bridge: B): void {
    this.finished.add(bridge);
  }

  /**
   * Retire and kill the session's running bridge. Returns true only when that
   * bridge was still mid-turn; a finished bridge whose child is still closing
   * is replaced silently.
   */
  replace(key: string): boolean {
    this.retireRecovery(key);
    const bridge = this.running.get(key);
    if (!bridge) return false;
    // Retire before kill: the child can synchronously report close.
    this.disposed.add(bridge);
    this.release(key, bridge);
    if (!bridge.alive) return false;
    this.cleanup("replacement.kill", () => bridge.proc.kill());
    return !this.finished.has(bridge);
  }

  private end(bridge: B): void {
    if (!bridge.alive || this.ending.has(bridge)) return;
    this.ending.add(bridge);
    this.cleanup("bridge.cancel", () => this.cancel(bridge));
    this.cleanup("bridge.end", () => bridge.end());
  }

  /** Cancel without releasing ownership; the close handler still finalizes. */
  interrupt(bridge: B, heartbeat: Heartbeat): void {
    clearInterval(heartbeat);
    this.end(bridge);
  }

  // A client disconnect still allows recovery of a final checkpoint.
  disconnect(key: string, bridge: B, heartbeat: Heartbeat): void {
    clearInterval(heartbeat);
    this.release(key, bridge);
    if (this.disposed.has(bridge) || this.ending.has(bridge)) return;
    this.recovering.set(key, bridge);
    this.gracefulEnd(bridge);
  }

  dispose(key: string): void {
    this.retireRecovery(key);
    const paused = this.paused.get(key);
    const bridge = paused?.bridge ?? this.running.get(key);
    if (!bridge) return;
    const heartbeat = paused?.heartbeatTimer ?? this.heartbeats.get(bridge);
    this.disposed.add(bridge);
    this.release(key, bridge);
    if (!heartbeat) {
      this.cleanup("session.end", () => bridge.end());
      if (bridge.alive) this.cleanup("session.kill", () => bridge.proc.kill());
      return;
    }
    this.gracefulEnd(bridge);
  }

  private gracefulEnd(bridge: B): void {
    this.end(bridge);
    if (bridge.alive && !this.deadlines.has(bridge)) {
      const timer = setTimeout(() => {
        this.deadlines.delete(bridge);
        if (bridge.alive) this.cleanup("grace.kill", () => bridge.proc.kill());
      }, 10_000);
      timer.unref();
      this.deadlines.set(bridge, timer);
    }
  }

  shutdown(): void {
    const all = new Set([...this.running.values(), ...this.heartbeats.keys(), ...this.deadlines.keys()]);
    for (const bridge of this.recovering.values()) all.add(bridge);
    this.recovering.clear();
    for (const paused of this.paused.values()) {
      clearInterval(paused.heartbeatTimer);
      all.add(paused.bridge);
    }
    for (const timer of this.heartbeats.values()) clearInterval(timer);
    for (const timer of this.deadlines.values()) clearTimeout(timer);
    this.heartbeats.clear();
    this.deadlines.clear();
    this.paused.clear();
    this.running.clear();
    for (const bridge of all) this.disposed.add(bridge);
    for (const bridge of all) {
      this.end(bridge);
      if (bridge.alive) this.cleanup("shutdown.kill", () => bridge.proc.kill());
    }
  }
}
