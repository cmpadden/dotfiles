import { summarizeTool } from "./tool-summary.ts";

const DEFAULT_MAX_WORKING_CHARS = 72;
const THINKING_PROSE_THROTTLE_MS = 400;

const CODE_FENCE_RE = /```[\s\S]*?(?:```|$)/g;
const BOLD_HEADING_LINE_RE = /^\s*(?:[-*]\s+)?\*\*([^*\n]{3,90})\*\*\s*:?\s*$/;
const INLINE_BOLD_HEADING_RE = /^\s*(?:[-*]\s+)?\*\*([^*\n]{3,80})\*\*\s*[:—-]\s+/;
const ATX_HEADING_RE = /^\s*#{1,4}\s+([^\n]{3,90})\s*$/;
const FILLER_PREFIX_RE =
  /^(?:(?:okay|ok|alright|right|well|so|now|hmm+|aha|wait|hold on|good|great|nice|first|next|then|also|finally|let'?s|let me|i need to|i should|i'll|i will|i want to|i'm going to|i can|we need to|we should|we can|we'll)\b[,!:\s—-]*)+/i;
const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;

function cleanInlineText(raw: string): string {
  return raw
    .replace(ANSI_RE, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[`*_~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateText(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 1) return "…";
  const slice = clean.slice(0, maxChars - 1);
  const lastSpace = slice.lastIndexOf(" ");
  if (lastSpace >= Math.floor(maxChars * 0.6)) {
    return `${slice.slice(0, lastSpace).trimEnd()}…`;
  }
  return `${slice.trimEnd()}…`;
}

function capitalize(text: string): string {
  if (!text) return "";
  return /^[a-z]/.test(text) ? text[0]!.toUpperCase() + text.slice(1) : text;
}

export interface ThinkingIntentResult {
  text: string;
  isHeading: boolean;
}

/**
 * Extract a concise human-readable intent phrase from a streaming thinking block.
 * Prefers completed markdown/bold section headings; falls back to the latest
 * completed prose clause with conversational filler stripped.
 */
export function extractThinkingIntent(thinkingText: string): ThinkingIntentResult | undefined {
  if (!thinkingText || !thinkingText.trim()) return undefined;

  const stripped = thinkingText.replace(CODE_FENCE_RE, "\n");
  const lines = stripped.split("\n");

  // 1. Prefer the most recent completed markdown heading (`**Checking tests**` or `### Checking tests`)
  let latestHeading: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const isLastLine = i === lines.length - 1;
    const boldLine = BOLD_HEADING_LINE_RE.exec(line);
    if (boldLine) {
      const cleaned = cleanInlineText(boldLine[1]!).replace(/[.!?:;]+$/, "").trim();
      if (cleaned.length >= 4) latestHeading = cleaned;
      continue;
    }
    const inlineBold = INLINE_BOLD_HEADING_RE.exec(line);
    if (inlineBold) {
      const cleaned = cleanInlineText(inlineBold[1]!).replace(/[.!?:;]+$/, "").trim();
      if (cleaned.length >= 4) latestHeading = cleaned;
      continue;
    }
    // Wait for a newline before committing an ATX heading so we don't emit a partial streaming word
    if (!isLastLine) {
      const atx = ATX_HEADING_RE.exec(line);
      if (atx) {
        const cleaned = cleanInlineText(atx[1]!).replace(/[.!?:;]+$/, "").trim();
        if (cleaned.length >= 4) latestHeading = cleaned;
      }
    }
  }
  if (latestHeading) {
    return { text: truncateText(capitalize(latestHeading), 56), isHeading: true };
  }

  // 2. Fallback: latest meaningful completed sentence/line from prose thinking
  for (let i = lines.length - 1; i >= 0; i--) {
    const rawLine = lines[i]!.trim();
    if (!rawLine) continue;
    const isLastLine = i === lines.length - 1;

    // On the actively streaming last line, require either punctuation or enough words to avoid half-words
    let candidate = rawLine;
    if (isLastLine) {
      const sentenceEnd = /[.?!:]\s/.exec(rawLine);
      if (sentenceEnd) {
        candidate = rawLine.slice(0, sentenceEnd.index);
      } else if (rawLine.length < 24) {
        continue;
      } else {
        const lastSpace = rawLine.lastIndexOf(" ");
        if (lastSpace < 16) continue;
        candidate = rawLine.slice(0, lastSpace);
      }
    } else {
      // Take the last non-trivial sentence on completed lines
      const sentences = rawLine.split(/(?<=[.?!])\s+/).filter((s) => s.trim().length > 0);
      candidate = sentences[sentences.length - 1] ?? rawLine;
    }

    // Strip bullet markers, markdown, and conversational filler
    candidate = candidate.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "");
    candidate = cleanInlineText(candidate);
    candidate = candidate.replace(FILLER_PREFIX_RE, "").trim();
    candidate = candidate.replace(/[.!?:;]+$/, "").trim();

    // Trim long clauses at a natural break
    const clauseBreak = /\s+[—–]\s+|;\s+/.exec(candidate);
    if (clauseBreak && clauseBreak.index >= 16) {
      candidate = candidate.slice(0, clauseBreak.index).trim();
    }

    if (candidate.length < 6) continue;
    // Skip lines that look like raw paths, JSON, or code dumps
    if (/^[{[\(<\/$]/.test(candidate)) continue;

    return { text: truncateText(capitalize(candidate), 56), isHeading: false };
  }

  return undefined;
}

export interface ActiveToolInfo {
  toolName: string;
  args: unknown;
}

function narrateSingleTool(tool: ActiveToolInfo, cwd: string): string {
  const { displayName, summary, context } = summarizeTool(tool.toolName, tool.args, undefined, cwd);
  const cleanSummary = summary === "..." ? "" : summary;

  switch (tool.toolName) {
    case "read":
      return cleanSummary ? `Reading ${cleanSummary}` : "Reading file";
    case "edit":
      return cleanSummary ? `Editing ${cleanSummary}` : "Editing file";
    case "write":
      return cleanSummary ? `Writing ${cleanSummary}` : "Writing file";
    case "bash":
    case "powershell": {
      if (!cleanSummary) return "Running command";
      return context ? `Running ${cleanSummary} in ${context}` : `Running ${cleanSummary}`;
    }
    case "grep":
      return cleanSummary ? `Searching ${cleanSummary}` : "Searching files";
    case "find":
      return cleanSummary ? `Finding ${cleanSummary}` : "Finding files";
    case "ls": {
      const target = cleanSummary === "." && context ? context : cleanSummary;
      return target ? `Listing ${target}` : "Listing files";
    }
    case "delegate":
      return cleanSummary ? `Delegating: ${cleanSummary}` : "Delegating task";
    case "desktop":
      return cleanSummary
        ? `Desktop ${cleanSummary}${context ? ` (${context})` : ""}`
        : "Using desktop";
    default:
      return cleanSummary ? `Running ${displayName} ${cleanSummary}` : `Running ${displayName}`;
  }
}

/** Produce a concise plain-English narration of one or more currently running tools. */
export function narrateToolActivity(tools: readonly ActiveToolInfo[], cwd: string): string {
  if (tools.length === 0) return "";
  if (tools.length === 1) return narrateSingleTool(tools[0]!, cwd);

  const first = tools[0]!;
  const allSame = tools.every((t) => t.toolName === first.toolName);
  const firstSummary = summarizeTool(first.toolName, first.args, undefined, cwd).summary;
  const firstHint = firstSummary && firstSummary !== "..." ? ` (${truncateText(firstSummary, 24)}, …)` : "";

  if (allSame) {
    switch (first.toolName) {
      case "read":
        return `Reading ${tools.length} files${firstHint}`;
      case "edit":
        return `Editing ${tools.length} files${firstHint}`;
      case "write":
        return `Writing ${tools.length} files${firstHint}`;
      case "bash":
      case "powershell":
        return `Running ${tools.length} commands${firstHint}`;
      case "grep":
        return `Searching ${tools.length} patterns`;
      case "find":
        return `Finding ${tools.length} patterns`;
      default:
        return `Running ${tools.length} ${first.toolName} calls`;
    }
  }

  return `${truncateText(narrateSingleTool(first, cwd), 44)} (+${tools.length - 1} more)`;
}

function wordsOverlapHeavily(a: string, b: string): boolean {
  const norm = (s: string) =>
    new Set(
      s
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
        .split(/\s+/)
        .filter((w) => w.length >= 3),
    );
  const wa = norm(a);
  const wb = norm(b);
  if (wa.size === 0 || wb.size === 0) return false;
  let shared = 0;
  for (const w of wa) {
    if (wb.has(w)) shared++;
  }
  return shared / Math.min(wa.size, wb.size) >= 0.75;
}

export interface WorkingStatusOptions {
  maxChars?: number;
  now?: () => number;
}

/**
 * Tracks live assistant thinking and active tool executions to produce a concise
 * single-line status string for Pi's `ctx.ui.setWorkingMessage(...)`.
 */
export class WorkingStatusTracker {
  private phase: "idle" | "thinking" | "tools" | "responding" = "idle";
  private thinkingText = "";
  private thinkingIntent: string | undefined;
  private lastThinkingProseAt = 0;
  private activeTools = new Map<string, ActiveToolInfo>();
  private cwd = "";
  private lastEmitted: string | undefined = undefined;
  private readonly maxChars: number;
  private readonly now: () => number;

  constructor(options: WorkingStatusOptions = {}) {
    this.maxChars = options.maxChars ?? DEFAULT_MAX_WORKING_CHARS;
    this.now = options.now ?? (() => Date.now());
  }

  reset(): void {
    this.phase = "idle";
    this.thinkingText = "";
    this.thinkingIntent = undefined;
    this.lastThinkingProseAt = 0;
    this.activeTools.clear();
    this.lastEmitted = undefined;
  }

  onAgentStart(cwd: string): void {
    this.cwd = cwd;
    this.phase = "thinking";
    this.thinkingText = "";
    this.thinkingIntent = undefined;
    this.lastThinkingProseAt = 0;
    this.activeTools.clear();
  }

  onMessageStart(role: string | undefined): void {
    if (role === "assistant") {
      this.thinkingText = "";
      this.lastThinkingProseAt = 0;
    }
  }

  onAssistantEvent(event: { type?: string; delta?: string } | undefined, cwd: string): void {
    if (!event?.type) return;
    this.cwd = cwd;

    if (event.type === "thinking_start") {
      this.phase = "thinking";
      this.thinkingText = "";
      return;
    }

    if (event.type === "thinking_delta" && typeof event.delta === "string") {
      this.phase = "thinking";
      this.thinkingText += event.delta;
      const extracted = extractThinkingIntent(this.thinkingText);
      if (extracted) {
        const now = this.now();
        if (extracted.isHeading || !this.thinkingIntent || now - this.lastThinkingProseAt >= THINKING_PROSE_THROTTLE_MS) {
          this.thinkingIntent = extracted.text;
          if (!extracted.isHeading) {
            this.lastThinkingProseAt = now;
          }
        }
      }
      return;
    }

    if (event.type === "text_delta" && typeof event.delta === "string" && event.delta.trim().length > 0) {
      if (this.activeTools.size === 0) {
        this.phase = "responding";
      }
    }
  }

  onToolStart(toolCallId: string, toolName: string, args: unknown, cwd: string): void {
    this.cwd = cwd;
    this.phase = "tools";
    this.activeTools.set(toolCallId, { toolName, args });
  }

  onToolEnd(toolCallId: string): void {
    this.activeTools.delete(toolCallId);
    if (this.activeTools.size === 0 && this.phase === "tools") {
      this.phase = "thinking";
    }
  }

  computeMessage(): string | undefined {
    if (this.activeTools.size > 0) {
      const narration = narrateToolActivity([...this.activeTools.values()], this.cwd);
      if (this.thinkingIntent && !wordsOverlapHeavily(this.thinkingIntent, narration)) {
        const intentBudget = Math.min(36, Math.floor(this.maxChars * 0.48));
        const intentPart = truncateText(this.thinkingIntent, intentBudget);
        const toolBudget = Math.max(12, this.maxChars - intentPart.length - 3);
        const toolPart = truncateText(narration, toolBudget);
        return truncateText(`${intentPart} · ${toolPart}`, this.maxChars);
      }
      return truncateText(narration, this.maxChars);
    }

    if (this.phase === "responding") {
      return "Responding";
    }

    if (this.phase === "thinking") {
      return this.thinkingIntent ? truncateText(this.thinkingIntent, this.maxChars) : "Thinking";
    }

    return undefined;
  }

  /** Apply the computed working message only when it actually changed. */
  sync(apply: (message: string | undefined) => void): void {
    const next = this.computeMessage();
    if (next === this.lastEmitted) return;
    this.lastEmitted = next;
    apply(next);
  }

  clear(apply: (message: string | undefined) => void): void {
    this.reset();
    apply(undefined);
  }
}
