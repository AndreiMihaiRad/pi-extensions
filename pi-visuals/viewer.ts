/** Tabbed, scrollable overlay shared by every `/visuals` view. */
import type { ExtensionContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Key,
  matchesKey,
  replaceControlCharacters,
  stripTerminalSequences,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";

export type Paint = Pick<Theme, "fg" | "bold">;

export interface Rendered {
  /** Fixed rows above the scrolling body. */
  head: string[];
  body: string[];
}

/** What a handled key did: `reset` shows other content from its start, `keep` holds the scroll position. */
export type KeyOutcome = "reset" | "keep" | undefined;

export interface View {
  readonly id: string;
  readonly label: string;
  /** Key help for the footer; empty when none of the view's own keys would do anything. */
  readonly hint: string;
  /** Starts at the bottom and stays there until the user scrolls up. */
  readonly tail?: boolean;
  render(width: number, paint: Paint): Rendered;
  key?(data: string): KeyOutcome;
  /** A plain click on a body row. */
  click?(row: number): KeyOutcome;
  /** Reload data; called on open and after relevant events. */
  refresh?(): void;
  /** Called when a tail view stops or resumes following. */
  follow?(following: boolean): void;
  /** Whether elapsed times change without events. */
  live?(): boolean;
}

/** Makes text from tools, files and models safe to draw: no escape sequences or controls, tabs as spaces. */
export function plain(text: string): string {
  return replaceControlCharacters(stripTerminalSequences(text).replace(/\t/g, "    "));
}

export class Pane implements Component {
  private readonly tui: Pick<TUI, "requestRender" | "terminal">;
  private readonly paint: Paint;
  private readonly keys: Pick<KeybindingsManager, "matches">;
  private readonly close: () => void;
  private readonly views: readonly View[];
  private active: View;
  private scroll = 0;
  private following = true;
  private cache: { width: number; content: Rendered } | undefined;
  /** From the last layout, so that input never lays the content out again. */
  private layout = { bodyTop: 0, bodyRows: 0, maxScroll: 0, tabs: [] as { from: number; to: number; view: View }[] };
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    tui: Pick<TUI, "requestRender" | "terminal">,
    paint: Paint,
    keys: Pick<KeybindingsManager, "matches">,
    close: () => void,
    views: readonly View[],
    initial: string,
  ) {
    this.tui = tui;
    this.paint = paint;
    this.keys = keys;
    this.close = close;
    this.views = views;
    this.active = views.find((view) => view.id === initial) ?? views[0]!;
    this.show(this.active);
    this.timer = setInterval(() => {
      if (this.active.live?.()) this.repaint();
    }, 1000);
    this.timer.unref?.();
  }

  dispose(): void {
    clearInterval(this.timer);
  }

  invalidate(): void {
    this.cache = undefined;
  }

  /** New data arrived. */
  refresh(): void {
    this.reload();
    this.repaint();
  }

  /** Keeps the previous data when loading fails. */
  private reload(): void {
    try {
      this.active.refresh?.();
    } catch {
      /* cosmetic */
    }
  }

  private repaint(): void {
    this.cache = undefined;
    this.tui.requestRender();
  }

  private show(view: View): void {
    this.active = view;
    this.reload();
    this.reset();
  }

  private reset(): void {
    this.scroll = 0;
    this.setFollowing(true);
    this.repaint();
  }

  private setFollowing(following: boolean): void {
    this.following = following;
    if (this.active.tail) this.active.follow?.(following);
  }

  private step(by: number): void {
    this.show(this.views[(this.views.indexOf(this.active) + by + this.views.length) % this.views.length]!);
  }

  private scrollTo(row: number): void {
    const max = this.layout.maxScroll;
    const next = Math.max(0, Math.min(row, max));
    if (this.active.tail) {
      if (this.following && next < max) this.setFollowing(false);
      else if (!this.following && next === max && row >= max) this.setFollowing(true);
    }
    this.scroll = next;
    this.repaint();
  }

  private apply(outcome: KeyOutcome): boolean {
    if (outcome === "reset") this.reset();
    else if (outcome === "keep") this.repaint();
    return outcome !== undefined;
  }

  handleInput(data: string): void {
    const page = Math.max(1, this.layout.bodyRows - 1);
    if (this.keys.matches(data, "tui.select.cancel") || data === "q") this.close();
    else if (matchesKey(data, Key.tab)) this.step(1);
    else if (matchesKey(data, Key.shift("tab"))) this.step(-1);
    else if (this.keys.matches(data, "tui.select.up")) this.scrollTo(this.scroll - 1);
    else if (this.keys.matches(data, "tui.select.down")) this.scrollTo(this.scroll + 1);
    else if (this.keys.matches(data, "tui.select.pageUp")) this.scrollTo(this.scroll - page);
    else if (this.keys.matches(data, "tui.select.pageDown")) this.scrollTo(this.scroll + page);
    else if (matchesKey(data, Key.home)) this.scrollTo(0);
    else if (matchesKey(data, Key.end)) this.scrollTo(Infinity);
    else this.apply(this.active.key?.(data));
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "wheel") {
      this.scrollTo(this.scroll + (event.wheelDelta ?? 0));
      return { handled: true };
    }
    // Drags select text; double, modified and other clicks are not a toggle.
    const plainClick =
      event.type === "click" && event.button === "left" && (event.clickCount ?? 1) === 1 && !event.shift && !event.alt && !event.ctrl;
    if (!plainClick) return undefined;
    if (event.y === 1) {
      const tab = this.layout.tabs.find(({ from, to }) => event.x >= from && event.x < to);
      if (!tab) return undefined;
      this.show(tab.view);
      return { handled: true };
    }
    const row = event.y - this.layout.bodyTop;
    if (row < 0 || row >= this.layout.bodyRows) return undefined;
    return this.apply(this.active.click?.(row + this.scroll)) ? { handled: true } : undefined;
  }

  /** An error here would take down the whole terminal interface. */
  private content(width: number): Rendered {
    try {
      return this.active.render(width, this.paint);
    } catch {
      return { head: [], body: ["This view could not be drawn"] };
    }
  }

  render(width: number): string[] {
    const inner = Math.max(1, width - 4);
    if (this.cache?.width !== width) this.cache = { width, content: this.content(inner) };
    const { head, body } = this.cache.content;
    const border = (text: string): string => this.paint.fg("borderMuted", text);
    const row = (text: string): string => `${border("│")} ${truncateToWidth(text, inner, "…", true)} ${border("│")}`;

    const height = Math.max(6, Math.floor(this.tui.terminal.rows * 0.8));
    // Borders, tabs and key help take four rows; the body keeps at least one.
    const headRows = head.slice(0, Math.max(0, height - 5));
    const bodyRows = height - 4 - headRows.length;
    const maxScroll = Math.max(0, body.length - bodyRows);
    this.scroll = this.active.tail && this.following ? maxScroll : Math.min(this.scroll, maxScroll);
    this.layout = { bodyTop: 2 + headRows.length, bodyRows, maxScroll, tabs: [] };

    let column = 2;
    const tabs = this.views.map((view) => {
      this.layout.tabs.push({ from: column, to: column + visibleWidth(view.label), view });
      column += visibleWidth(view.label) + 2;
      return view === this.active ? this.paint.bold(this.paint.fg("accent", view.label)) : this.paint.fg("muted", view.label);
    });
    const visible = body.slice(this.scroll, this.scroll + bodyRows);
    const position = maxScroll > 0 ? `${Math.round((this.scroll / maxScroll) * 100)}% · ` : "";
    const hint = this.active.hint ? `${this.active.hint} · ` : "";
    const line = "─".repeat(Math.max(0, width - 2));
    return [
      border(`╭${line}╮`),
      row(tabs.join("  ")),
      ...headRows.map(row),
      ...visible.map(row),
      ...Array.from({ length: bodyRows - visible.length }, () => row("")),
      row(this.paint.fg("dim", `${position}${hint}tab view · esc close`)),
      border(`╰${line}╯`),
    ].map((text) => truncateToWidth(text, width, ""));
  }
}

export interface OpenPane {
  refresh(): void;
  close(): void;
}

/** Opens the overlay; `closed` resolves when it is gone. */
export function openPane(ctx: ExtensionContext, views: readonly View[], initial: string): { pane: OpenPane; closed: Promise<void> } {
  let component: Pane | undefined;
  let finish: (() => void) | undefined;
  let ended = false;
  const close = (): void => {
    ended = true;
    finish?.();
  };
  const closed = ctx.ui
    .custom<void>(
      (tui, theme, keys, done) => {
        finish = () => done();
        component = new Pane(tui, theme, keys, close, views, initial);
        if (ended) queueMicrotask(close);
        return component;
      },
      { overlay: true, overlayOptions: { anchor: "center", width: "90%", maxHeight: "90%" } },
    )
    .finally(() => component?.dispose());
  return { pane: { refresh: () => component?.refresh(), close }, closed };
}
