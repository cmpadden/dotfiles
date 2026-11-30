import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type {
  ExtensionAPI,
  ExtensionContext,
  Theme,
  ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import type { Component, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export type ToolRenderContext = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];
import {
  computeGroupLayout,
  extractErrorPreview,
  formatDuration,
  type FormattedRowInput,
  renderErrorPreviewLine,
  renderToolRowLine,
  summarizeTool,
  textFromResult,
  type ToolRowStatus,
} from "./tool-summary.ts";

interface ToolRowState {
  toolCallId: string;
  toolName: string;
  args: unknown;
  result?: AgentToolResult<unknown>;
  isError: boolean;
  isPartial: boolean;
  executionStarted: boolean;
  argsComplete: boolean;
  hasImage: boolean;
  durationMs?: number;
  startedAt?: number;
  endedAt?: number;
  lastGlobalExpanded: boolean;
  localExpanded: boolean;
  cwd: string;
  outputPad: number;
  showImages: boolean;
  invalidate?: () => void;
  contextState?: unknown;
  baseRenderers?: ToolRenderers;
  baseState: Record<string, unknown>;
  baseCallComponent?: Component;
  baseResultComponent?: Component;
  keyText: ToolRenderContext["keyText"];
  keyHint: ToolRenderContext["keyHint"];
  runId?: string;
}

interface ToolRun {
  id: string;
  memberIds: string[];
  closed: boolean;
}

const EMPTY_COMPONENT: Component = {
  render: () => [],
  invalidate: () => {},
};

function hasImageBlock(result: AgentToolResult<unknown> | undefined): boolean {
  if (!result || !Array.isArray(result.content)) return false;
  return result.content.some((block) => block.type === "image");
}

function assistantMessageHasVisibleContent(
  msg: { content?: unknown; stopReason?: string },
  hideThinkingBlock: boolean,
): boolean {
  if (msg.stopReason === "length") return true;
  if (!Array.isArray(msg.content)) return false;
  let hasToolCalls = false;
  for (const block of msg.content) {
    if (!block || typeof block !== "object") continue;
    const typed = block as { type?: string; text?: string; thinking?: string };
    if (typed.type === "toolCall") {
      hasToolCalls = true;
      continue;
    }
    if (typed.type === "text" && typeof typed.text === "string" && typed.text.trim().length > 0) {
      return true;
    }
    if (
      !hideThinkingBlock &&
      typed.type === "thinking" &&
      typeof typed.thinking === "string" &&
      typed.thinking.trim().length > 0
    ) {
      return true;
    }
  }
  if (!hasToolCalls && (msg.stopReason === "aborted" || msg.stopReason === "error")) {
    return true;
  }
  return false;
}

function extractToolCalls(content: unknown): Array<{ id: string; name: string; arguments: unknown }> {
  if (!Array.isArray(content)) return [];
  const calls: Array<{ id: string; name: string; arguments: unknown }> = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const typed = block as { type?: string; id?: string; name?: string; arguments?: unknown };
    if (typed.type === "toolCall" && typeof typed.id === "string" && typeof typed.name === "string") {
      calls.push({ id: typed.id, name: typed.name, arguments: typed.arguments });
    }
  }
  return calls;
}

function rowDurationMs(row: ToolRowState): number | undefined {
  if (!row.isPartial && row.durationMs !== undefined) {
    return row.durationMs;
  }
  if (row.startedAt !== undefined) {
    const end = row.isPartial ? Date.now() : (row.endedAt ?? Date.now());
    return Math.max(0, end - row.startedAt);
  }
  return undefined;
}

function rowStatus(row: ToolRowState): ToolRowStatus {
  if (row.isPartial) return "running";
  return row.isError ? "failed" : "done";
}

function toFormattedRow(row: ToolRowState): FormattedRowInput {
  const { displayName, summary, context, diffStats } = summarizeTool(row.toolName, row.args, row.result, row.cwd);
  return {
    toolName: row.toolName,
    displayName,
    summary,
    context,
    diffStats,
    status: rowStatus(row),
    durationText: formatDuration(rowDurationMs(row), row.isPartial),
    expanded: row.localExpanded,
  };
}

function renderExpandedFallback(row: ToolRowState, width: number, theme: Theme): string[] {
  const lines: string[] = [];
  if (row.args && typeof row.args === "object") {
    for (const [key, value] of Object.entries(row.args as Record<string, unknown>)) {
      const formatted = typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
      for (const rawLine of formatted.split("\n")) {
        lines.push(truncateToWidth(theme.fg("muted", `${key}: ${rawLine}`), width, ""));
      }
    }
  }
  const output = textFromResult(row.result);
  if (output) {
    for (const rawLine of output.split("\n")) {
      const color = row.isError ? "error" : "toolOutput";
      lines.push(truncateToWidth(theme.fg(color, rawLine), width, ""));
    }
  }
  return lines;
}

function renderExpandedBody(
  row: ToolRowState,
  width: number,
  theme: Theme,
  onInvalidate: () => void,
): string[] {
  const guide = `${" ".repeat(Math.max(1, row.outputPad))}${theme.fg("borderMuted", "│")} `;
  const guideWidth = visibleWidth(guide);
  const innerWidth = Math.max(10, width - guideWidth);
  const rawLines: string[] = [];

  const base = row.baseRenderers;
  if (base && (base.renderCall || base.renderResult)) {
    const makeCtx = (lastComponent: Component | undefined): ToolRenderContext => ({
      args: row.args,
      toolCallId: row.toolCallId,
      invalidate: onInvalidate,
      lastComponent,
      state: row.baseState,
      cwd: row.cwd,
      executionStarted: row.executionStarted,
      argsComplete: row.argsComplete,
      isPartial: row.isPartial,
      expanded: true,
      showImages: row.showImages,
      isError: row.isError,
      durationMs: row.isPartial ? undefined : row.durationMs,
      outputPad: 0,
      keyText: row.keyText,
      keyHint: row.keyHint,
    });

    if (base.renderCall) {
      try {
        const comp = base.renderCall(row.args, theme, makeCtx(row.baseCallComponent));
        row.baseCallComponent = comp;
        rawLines.push(...comp.render(innerWidth));
      } catch {
        row.baseCallComponent = undefined;
      }
    }
    if (row.result && base.renderResult) {
      try {
        const comp = base.renderResult(
          row.result,
          { expanded: true, isPartial: row.isPartial },
          theme,
          makeCtx(row.baseResultComponent),
        );
        row.baseResultComponent = comp;
        rawLines.push(...comp.render(innerWidth));
      } catch {
        row.baseResultComponent = undefined;
      }
    }
  } else {
    rawLines.push(...renderExpandedFallback(row, innerWidth, theme));
  }

  // Trim leading/trailing blank lines so expanded output sits tightly beneath its row
  const isBlank = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").trim().length === 0;
  let start = 0;
  let end = rawLines.length;
  while (start < end && isBlank(rawLines[start]!)) start++;
  while (end > start && isBlank(rawLines[end - 1]!)) end--;

  const trimmed = rawLines.slice(start, end);
  return trimmed.map((line) => truncateToWidth(`${guide}${line}`, width, ""));
}

/** Tracks contiguous tool runs and coordinates leader/follower rendering. */
export class ToolRunTracker {
  private readonly rows = new Map<string, ToolRowState>();
  private readonly runs = new Map<string, ToolRun>();
  private activeRunId: string | undefined;
  private nextRunSeq = 1;
  private timer: ReturnType<typeof setInterval> | undefined;
  private inTuiSession = false;
  private hideThinkingBlock = true;
  private invalidating = false;

  // Streaming assistant message tracking (to detect text before tool calls)
  private streamingAssistantHadVisiblePrefix = false;
  private streamingAssistantClosedPriorRun = false;

  setTuiActive(active: boolean, hideThinkingBlock?: boolean): void {
    this.inTuiSession = active;
    if (hideThinkingBlock !== undefined) {
      this.hideThinkingBlock = hideThinkingBlock;
    }
  }

  getHideThinkingBlock(): boolean {
    return this.hideThinkingBlock;
  }

  setHideThinkingBlock(hide: boolean): void {
    this.hideThinkingBlock = hide;
  }

  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.rows.clear();
    this.runs.clear();
    this.activeRunId = undefined;
  }

  private createRun(): ToolRun {
    const run: ToolRun = {
      id: `run-${this.nextRunSeq++}`,
      memberIds: [],
      closed: false,
    };
    this.runs.set(run.id, run);
    this.activeRunId = run.id;
    return run;
  }

  closeActiveRun(): void {
    if (!this.activeRunId) return;
    const run = this.runs.get(this.activeRunId);
    if (run) run.closed = true;
    this.activeRunId = undefined;
  }

  private getOrOpenActiveRun(): ToolRun {
    if (this.activeRunId) {
      const existing = this.runs.get(this.activeRunId);
      if (existing && !existing.closed) return existing;
    }
    return this.createRun();
  }

  private ensureMemberInActiveRun(toolCallId: string): ToolRun {
    const existingRow = this.rows.get(toolCallId);
    if (existingRow?.runId) {
      const existingRun = this.runs.get(existingRow.runId);
      if (existingRun) return existingRun;
    }
    const run = this.getOrOpenActiveRun();
    if (!run.memberIds.includes(toolCallId)) {
      run.memberIds.push(toolCallId);
    }
    if (existingRow) {
      existingRow.runId = run.id;
    }
    return run;
  }

  /** Split a run right before `toolCallId` so `toolCallId` starts a fresh run. */
  private splitRunBefore(toolCallId: string): void {
    const row = this.rows.get(toolCallId);
    const runId = row?.runId ?? this.findRunIdForMember(toolCallId);
    if (!runId) return;
    const run = this.runs.get(runId);
    if (!run) return;
    const index = run.memberIds.indexOf(toolCallId);
    if (index <= 0) return;

    const beforeIds = run.memberIds.slice(0, index);
    const afterIds = run.memberIds.slice(index);

    run.memberIds = beforeIds;
    run.closed = true;

    const nextRun: ToolRun = {
      id: `run-${this.nextRunSeq++}`,
      memberIds: afterIds,
      closed: false,
    };
    this.runs.set(nextRun.id, nextRun);
    if (this.activeRunId === run.id) {
      this.activeRunId = nextRun.id;
    }
    for (const id of afterIds) {
      const member = this.rows.get(id);
      if (member) member.runId = nextRun.id;
    }

    this.invalidateLeaderOfRun(run);
    this.invalidateLeaderOfRun(nextRun);
  }

  /** Isolate a single tool call (e.g. one returning an inline image) into its own closed run. */
  private isolateMember(toolCallId: string): void {
    const runId = this.rows.get(toolCallId)?.runId ?? this.findRunIdForMember(toolCallId);
    if (!runId) return;
    const run = this.runs.get(runId);
    if (!run) return;
    if (run.memberIds.length === 1 && run.memberIds[0] === toolCallId) {
      run.closed = true;
      if (this.activeRunId === run.id) this.activeRunId = undefined;
      return;
    }

    const index = run.memberIds.indexOf(toolCallId);
    if (index === -1) return;

    const beforeIds = run.memberIds.slice(0, index);
    const afterIds = run.memberIds.slice(index + 1);
    const wasActive = this.activeRunId === run.id;
    const wasClosed = run.closed;

    const affectedRuns: ToolRun[] = [];

    if (beforeIds.length > 0) {
      run.memberIds = beforeIds;
      run.closed = true;
      affectedRuns.push(run);
    } else {
      this.runs.delete(run.id);
    }

    const soloRun: ToolRun = {
      id: `run-${this.nextRunSeq++}`,
      memberIds: [toolCallId],
      closed: true,
    };
    this.runs.set(soloRun.id, soloRun);
    const soloRow = this.rows.get(toolCallId);
    if (soloRow) soloRow.runId = soloRun.id;
    affectedRuns.push(soloRun);

    if (afterIds.length > 0) {
      const tailRun: ToolRun = {
        id: `run-${this.nextRunSeq++}`,
        memberIds: afterIds,
        closed: wasClosed,
      };
      this.runs.set(tailRun.id, tailRun);
      for (const id of afterIds) {
        const m = this.rows.get(id);
        if (m) m.runId = tailRun.id;
      }
      if (wasActive) this.activeRunId = tailRun.id;
      affectedRuns.push(tailRun);
    } else if (wasActive) {
      this.activeRunId = undefined;
    }

    for (const affected of affectedRuns) {
      this.invalidateLeaderOfRun(affected);
    }
  }

  private findRunIdForMember(toolCallId: string): string | undefined {
    for (const run of this.runs.values()) {
      if (run.memberIds.includes(toolCallId)) return run.id;
    }
    return undefined;
  }

  /** Rebuild run grouping from the canonical active session branch. */
  syncFromBranch(entries: ReadonlyArray<Record<string, unknown>>, hideThinkingBlock: boolean): void {
    this.hideThinkingBlock = hideThinkingBlock;
    this.runs.clear();
    this.activeRunId = undefined;
    this.streamingAssistantHadVisiblePrefix = false;
    this.streamingAssistantClosedPriorRun = false;

    // Clear stale run links and context bindings (components may be recreated on reload/tree)
    const previousInvalidators: Array<() => void> = [];
    for (const row of this.rows.values()) {
      row.runId = undefined;
      row.contextState = undefined;
      if (row.invalidate) previousInvalidators.push(row.invalidate);
    }

    // Start from the most recent compaction boundary if present
    let startIndex = 0;
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i]?.type === "compaction") {
        startIndex = i + 1;
        break;
      }
    }

    const imageToolCallIds = new Set<string>();
    for (let i = startIndex; i < entries.length; i++) {
      const entry = entries[i];
      if (entry?.type !== "message") continue;
      const msg = entry.message as { role?: string; toolCallId?: string; content?: unknown } | undefined;
      if (msg?.role === "toolResult" && typeof msg.toolCallId === "string" && Array.isArray(msg.content)) {
        if (msg.content.some((c: unknown) => (c as { type?: string })?.type === "image")) {
          imageToolCallIds.add(msg.toolCallId);
        }
      }
    }

    for (let i = startIndex; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry) continue;

      if (entry.type === "branch_summary" || entry.type === "custom_message" || entry.type === "compaction") {
        this.closeActiveRun();
        continue;
      }

      if (entry.type !== "message") continue;
      const msg = entry.message as { role?: string; content?: unknown } | undefined;
      if (!msg) continue;

      if (msg.role === "user" || msg.role === "custom" || msg.role === "bashExecution") {
        this.closeActiveRun();
        continue;
      }

      if (msg.role === "assistant") {
        if (assistantMessageHasVisibleContent(msg as { content?: unknown; stopReason?: string }, this.hideThinkingBlock)) {
          this.closeActiveRun();
        }
        for (const call of extractToolCalls(msg.content)) {
          if (imageToolCallIds.has(call.id)) {
            this.closeActiveRun();
            const solo = this.createRun();
            solo.memberIds.push(call.id);
            solo.closed = true;
            this.activeRunId = undefined;
            const existing = this.rows.get(call.id);
            if (existing) existing.runId = solo.id;
          } else {
            const run = this.getOrOpenActiveRun();
            if (!run.memberIds.includes(call.id)) {
              run.memberIds.push(call.id);
            }
            const existing = this.rows.get(call.id);
            if (existing) existing.runId = run.id;
          }
        }
      }
    }

    // Re-render any components that rendered before session_start fired (e.g. renderBeforeBind)
    for (const inv of previousInvalidators) {
      this.safeInvalidate(inv);
    }
  }

  onMessageStart(message: { role?: string; content?: unknown; stopReason?: string }): void {
    if (message.role === "user" || message.role === "custom" || message.role === "bashExecution") {
      this.closeActiveRun();
      return;
    }
    if (message.role === "assistant") {
      this.streamingAssistantHadVisiblePrefix = assistantMessageHasVisibleContent(message, this.hideThinkingBlock);
      this.streamingAssistantClosedPriorRun = false;
      if (this.streamingAssistantHadVisiblePrefix) {
        this.closeActiveRun();
        this.streamingAssistantClosedPriorRun = true;
      }
    }
  }

  onMessageUpdate(message: { role?: string; content?: unknown; stopReason?: string }): void {
    if (message.role !== "assistant") return;

    const hasVisible = assistantMessageHasVisibleContent(message, this.hideThinkingBlock);
    const calls = extractToolCalls(message.content);

    if (hasVisible) {
      this.streamingAssistantHadVisiblePrefix = true;
      if (!this.streamingAssistantClosedPriorRun) {
        this.streamingAssistantClosedPriorRun = true;
        if (calls.length > 0) {
          this.splitRunBefore(calls[0]!.id);
        } else {
          this.closeActiveRun();
        }
      }
    }

    for (const call of calls) {
      this.ensureMemberInActiveRun(call.id);
    }
  }

  onMessageEnd(message: { role?: string; content?: unknown; stopReason?: string }): void {
    if (message.role !== "assistant") return;
    this.onMessageUpdate(message);
    this.streamingAssistantHadVisiblePrefix = false;
    this.streamingAssistantClosedPriorRun = false;
  }

  private safeInvalidate(fn: (() => void) | undefined): void {
    if (!fn || this.invalidating) return;
    this.invalidating = true;
    try {
      fn();
    } finally {
      this.invalidating = false;
    }
  }

  private invalidateLeaderOfRun(run: ToolRun | undefined): void {
    if (!run || run.memberIds.length === 0) return;
    const leaderId = run.memberIds[0]!;
    const leader = this.rows.get(leaderId);
    this.safeInvalidate(leader?.invalidate);
  }

  private syncTimer(): void {
    let anyRunning = false;
    for (const row of this.rows.values()) {
      if (row.executionStarted && row.isPartial) {
        anyRunning = true;
        break;
      }
    }

    if (anyRunning && !this.timer) {
      this.timer = setInterval(() => {
        const leaders = new Set<() => void>();
        let stillRunning = false;
        for (const row of this.rows.values()) {
          if (row.executionStarted && row.isPartial) {
            stillRunning = true;
            const run = row.runId ? this.runs.get(row.runId) : undefined;
            const leader = run ? this.rows.get(run.memberIds[0] ?? "") : row;
            if (leader?.invalidate) leaders.add(leader.invalidate);
          }
        }
        if (!stillRunning && this.timer) {
          clearInterval(this.timer);
          this.timer = undefined;
          return;
        }
        for (const inv of leaders) {
          this.safeInvalidate(inv);
        }
      }, 1000);
    } else if (!anyRunning && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** Detect standalone calls (e.g. HTML export) that shouldn't mutate live TUI run state. */
  private isStandaloneContext(toolCallId: string, context: ToolRenderContext): boolean {
    if (!this.inTuiSession) return true;
    const existing = this.rows.get(toolCallId);
    if (existing?.contextState && existing.contextState !== context.state) {
      return true;
    }
    return false;
  }

  private upsertRow(
    toolName: string,
    args: unknown,
    context: ToolRenderContext,
    baseRenderers: ToolRenderers | undefined,
  ): { row: ToolRowState; run: ToolRun; isLeader: boolean } {
    let row = this.rows.get(context.toolCallId);
    if (!row) {
      row = {
        toolCallId: context.toolCallId,
        toolName,
        args,
        isError: context.isError,
        isPartial: context.isPartial,
        executionStarted: context.executionStarted,
        argsComplete: context.argsComplete,
        hasImage: false,
        durationMs: context.durationMs,
        lastGlobalExpanded: context.expanded,
        localExpanded: context.expanded,
        cwd: context.cwd,
        outputPad: context.outputPad,
        showImages: context.showImages,
        invalidate: context.invalidate,
        contextState: context.state,
        baseRenderers,
        baseState: {},
        keyText: context.keyText,
        keyHint: context.keyHint,
      };
      this.rows.set(context.toolCallId, row);
    } else {
      row.toolName = toolName;
      row.args = args;
      row.isError = context.isError;
      row.isPartial = context.isPartial;
      row.executionStarted = context.executionStarted;
      row.argsComplete = context.argsComplete;
      row.cwd = context.cwd;
      row.outputPad = context.outputPad;
      row.showImages = context.showImages;
      row.invalidate = context.invalidate;
      row.contextState ??= context.state;
      row.baseRenderers = baseRenderers;
      row.keyText = context.keyText;
      row.keyHint = context.keyHint;
      if (context.durationMs !== undefined) {
        row.durationMs = context.durationMs;
      }
      if (context.expanded !== row.lastGlobalExpanded) {
        row.lastGlobalExpanded = context.expanded;
        row.localExpanded = context.expanded;
      }
    }

    if (row.executionStarted && row.startedAt === undefined) {
      row.startedAt = Date.now();
    }
    if (!row.isPartial && row.startedAt !== undefined && row.endedAt === undefined) {
      row.endedAt = Date.now();
    }

    // Ensure run membership (prefer pre-synced run from branch/events)
    if (!row.runId) {
      const existingRunId = this.findRunIdForMember(row.toolCallId);
      if (existingRunId) {
        row.runId = existingRunId;
      } else {
        const run = this.getOrOpenActiveRun();
        if (!run.memberIds.includes(row.toolCallId)) {
          run.memberIds.push(row.toolCallId);
        }
        row.runId = run.id;
      }
    }

    const run = this.runs.get(row.runId)!;
    const isLeader = run.memberIds[0] === row.toolCallId;
    this.syncTimer();
    return { row, run, isLeader };
  }

  renderCall(
    toolName: string,
    args: unknown,
    theme: Theme,
    context: ToolRenderContext,
    baseRenderers: ToolRenderers | undefined,
  ): Component {
    if (this.isStandaloneContext(context.toolCallId, context)) {
      return createStandaloneRowComponent(toolName, args, undefined, theme, context, baseRenderers);
    }

    const { run, isLeader } = this.upsertRow(toolName, args, context, baseRenderers);

    if (!isLeader) {
      this.invalidateLeaderOfRun(run);
      return EMPTY_COMPONENT;
    }

    if (context.lastComponent instanceof ToolGroupComponent && context.lastComponent.leaderToolCallId === context.toolCallId) {
      context.lastComponent.setTheme(theme);
      context.lastComponent.invalidate();
      return context.lastComponent;
    }

    return new ToolGroupComponent(context.toolCallId, this, theme);
  }

  renderResult(
    toolName: string,
    result: AgentToolResult<unknown>,
    options: { expanded: boolean; isPartial: boolean },
    theme: Theme,
    context: ToolRenderContext,
    baseRenderers: ToolRenderers | undefined,
  ): Component {
    if (this.isStandaloneContext(context.toolCallId, context)) {
      return createStandaloneResultComponent(toolName, result, options, theme, context, baseRenderers);
    }

    const { row, run, isLeader } = this.upsertRow(toolName, context.args, context, baseRenderers);
    row.result = result;
    row.isPartial = options.isPartial;
    row.isError = context.isError;
    if (!options.isPartial && context.durationMs !== undefined) {
      row.durationMs = context.durationMs;
    }
    if (!options.isPartial && row.startedAt !== undefined && row.endedAt === undefined) {
      row.endedAt = Date.now();
    }

    const imagePresent = context.showImages && hasImageBlock(result);
    if (imagePresent && !row.hasImage) {
      row.hasImage = true;
      this.isolateMember(row.toolCallId);
    }

    this.syncTimer();

    const currentRun = row.runId ? this.runs.get(row.runId) : run;
    const currentIsLeader = currentRun?.memberIds[0] === row.toolCallId;
    if (!currentIsLeader || !isLeader) {
      this.invalidateLeaderOfRun(currentRun);
    }

    return EMPTY_COMPONENT;
  }

  getLeaderMembers(leaderToolCallId: string): ToolRowState[] {
    const row = this.rows.get(leaderToolCallId);
    if (!row?.runId) return [];
    const run = this.runs.get(row.runId);
    if (!run || run.memberIds[0] !== leaderToolCallId) return [];
    const members: ToolRowState[] = [];
    for (const id of run.memberIds) {
      const member = this.rows.get(id);
      if (member) members.push(member);
    }
    return members;
  }

  toggleRowExpanded(toolCallId: string): void {
    const row = this.rows.get(toolCallId);
    if (!row) return;
    row.localExpanded = !row.localExpanded;
    const run = row.runId ? this.runs.get(row.runId) : undefined;
    this.invalidateLeaderOfRun(run);
  }

  invalidateLeader(leaderToolCallId: string): void {
    const row = this.rows.get(leaderToolCallId);
    const run = row?.runId ? this.runs.get(row.runId) : undefined;
    this.invalidateLeaderOfRun(run);
  }
}

class ToolGroupComponent implements Component {
  readonly leaderToolCallId: string;
  private readonly tracker: ToolRunTracker;
  private theme: Theme;
  private rowRanges: Array<{ toolCallId: string; startY: number; endY: number }> = [];

  constructor(leaderToolCallId: string, tracker: ToolRunTracker, theme: Theme) {
    this.leaderToolCallId = leaderToolCallId;
    this.tracker = tracker;
    this.theme = theme;
  }

  setTheme(theme: Theme): void {
    this.theme = theme;
  }

  invalidate(): void {
    // Recomputed on next render(width)
  }

  render(width: number): string[] {
    const members = this.tracker.getLeaderMembers(this.leaderToolCallId);
    if (members.length === 0) {
      this.rowRanges = [];
      return [];
    }

    const formatted = members.map(toFormattedRow);
    const outputPad = members[0]!.outputPad;
    const layout = computeGroupLayout(formatted, width, outputPad);

    const lines: string[] = [];
    const ranges: Array<{ toolCallId: string; startY: number; endY: number }> = [];

    for (let i = 0; i < members.length; i++) {
      const row = members[i]!;
      const startY = lines.length;
      lines.push(renderToolRowLine(formatted[i]!, layout, width, this.theme));
      if (row.localExpanded) {
        const body = renderExpandedBody(row, width, this.theme, () =>
          this.tracker.invalidateLeader(this.leaderToolCallId),
        );
        lines.push(...body);
      } else if (row.isError && !row.isPartial) {
        const preview = extractErrorPreview(row.result);
        if (preview) {
          lines.push(renderErrorPreviewLine(preview, layout, width, this.theme));
        }
      }
      ranges.push({ toolCallId: row.toolCallId, startY, endY: lines.length });
    }

    this.rowRanges = ranges;
    return lines;
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "click" || event.button !== "left") return undefined;
    for (const range of this.rowRanges) {
      if (event.y >= range.startY && event.y < range.endY) {
        this.tracker.toggleRowExpanded(range.toolCallId);
        return { handled: true };
      }
    }
    return undefined;
  }
}

/** Pure standalone renderers used for HTML export or outside a live TUI session. */
function createStandaloneRowComponent(
  toolName: string,
  args: unknown,
  result: AgentToolResult<unknown> | undefined,
  theme: Theme,
  context: ToolRenderContext,
  _baseRenderers: ToolRenderers | undefined,
): Component {
  return {
    invalidate: () => {},
    render(width: number): string[] {
      const { displayName, summary, context: ctxText, diffStats } = summarizeTool(toolName, args, result, context.cwd);
      const row: FormattedRowInput = {
        toolName,
        displayName,
        summary,
        context: ctxText,
        diffStats,
        status: context.isPartial ? "running" : context.isError ? "failed" : "done",
        durationText: formatDuration(context.durationMs, context.isPartial),
        expanded: context.expanded,
      };
      const layout = computeGroupLayout([row], width, context.outputPad);
      return [renderToolRowLine(row, layout, width, theme)];
    },
  };
}

function createStandaloneResultComponent(
  toolName: string,
  result: AgentToolResult<unknown>,
  options: { expanded: boolean; isPartial: boolean },
  theme: Theme,
  context: ToolRenderContext,
  baseRenderers: ToolRenderers | undefined,
): Component {
  if (!options.expanded) {
    if (!context.isError || options.isPartial) return EMPTY_COMPONENT;
    const preview = extractErrorPreview(result);
    if (!preview) return EMPTY_COMPONENT;
    return {
      invalidate: () => {},
      render(width: number): string[] {
        const { displayName, summary, context: ctxText, diffStats } = summarizeTool(toolName, context.args, result, context.cwd);
        const row: FormattedRowInput = {
          toolName,
          displayName,
          summary,
          context: ctxText,
          diffStats,
          status: "failed",
          durationText: formatDuration(context.durationMs, false),
          expanded: false,
        };
        const layout = computeGroupLayout([row], width, context.outputPad);
        return [renderErrorPreviewLine(preview, layout, width, theme)];
      },
    };
  }
  return {
    invalidate: () => {},
    render(width: number): string[] {
      const row: ToolRowState = {
        toolCallId: context.toolCallId,
        toolName,
        args: context.args,
        result,
        isError: context.isError,
        isPartial: options.isPartial,
        executionStarted: context.executionStarted,
        argsComplete: context.argsComplete,
        hasImage: false,
        durationMs: context.durationMs,
        lastGlobalExpanded: true,
        localExpanded: true,
        cwd: context.cwd,
        outputPad: context.outputPad,
        showImages: context.showImages,
        baseRenderers,
        baseState: {},
        keyText: context.keyText,
        keyHint: context.keyHint,
      };
      return renderExpandedBody(row, width, theme, () => {});
    },
  };
}

export default function (pi: ExtensionAPI) {
  const tracker = new ToolRunTracker();
  let lastTuiCtx: ExtensionContext | undefined;
  let pendingResync = false;

  const readHideThinking = (): boolean => {
    try {
      return pi.getSettings().hideThinkingBlock ?? false;
    } catch {
      return false;
    }
  };

  const syncBranch = (ctx: ExtensionContext): void => {
    if (ctx.mode !== "tui") return;
    lastTuiCtx = ctx;
    const hideThinking = readHideThinking();
    tracker.setTuiActive(true, hideThinking);
    tracker.syncFromBranch(
      ctx.sessionManager.getBranch() as unknown as ReadonlyArray<Record<string, unknown>>,
      hideThinking,
    );
  };

  const checkThinkingVisibilityChange = (): void => {
    if (!lastTuiCtx || pendingResync) return;
    if (readHideThinking() !== tracker.getHideThinkingBlock()) {
      pendingResync = true;
      queueMicrotask(() => {
        pendingResync = false;
        if (lastTuiCtx) syncBranch(lastTuiCtx);
      });
    }
  };

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    ctx.ui.setToolsExpanded(false);
    // Suppress the "Thinking..." placeholder when thinking blocks are hidden so
    // tool-only assistant turns emit zero lines between folded tool rows.
    ctx.ui.setHiddenThinkingLabel("");
    syncBranch(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    syncBranch(ctx);
  });

  pi.on("session_compact", (_event, ctx) => {
    syncBranch(ctx);
  });

  pi.on("session_shutdown", () => {
    lastTuiCtx = undefined;
    tracker.dispose();
  });

  pi.on("message_start", (event) => {
    checkThinkingVisibilityChange();
    tracker.onMessageStart(event.message as { role?: string; content?: unknown; stopReason?: string });
  });

  pi.on("message_update", (event) => {
    tracker.onMessageUpdate(event.message as { role?: string; content?: unknown; stopReason?: string });
  });

  pi.on("message_end", (event) => {
    tracker.onMessageEnd(event.message as { role?: string; content?: unknown; stopReason?: string });
  });

  pi.registerToolRenderer((toolName, next) => {
    const base = next();
    return {
      renderShell: "self",
      renderCall: (args, theme, context) => {
        checkThinkingVisibilityChange();
        return tracker.renderCall(toolName, args, theme, context, base);
      },
      renderResult: (result, options, theme, context) =>
        tracker.renderResult(toolName, result, options, theme, context, base),
    };
  });
}
