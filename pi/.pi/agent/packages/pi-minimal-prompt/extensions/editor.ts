import {
  type ContextUsage,
  CustomEditor,
  type ExtensionAPI,
  type ExtensionContext,
  type KeybindingsManager,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import {
  type EditorTheme,
  type TUI,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";

const HOME_DIRECTORY = homedir();
const CONTEXT_WARN_TOKENS = 150_000;
const CONTEXT_ERROR_TOKENS = 250_000;
const CONTEXT_WARN_PERCENT = 70;
const CONTEXT_ERROR_PERCENT = 90;

export function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${millions >= 10 ? Math.round(millions) : millions.toFixed(1).replace(/\.0$/, "")}m`;
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(Math.round(tokens));
}

export function formatContextUsage(usage: ContextUsage | undefined): string {
  if (!usage) return "";
  if (usage.tokens != null && usage.percent != null) {
    return `${formatTokenCount(usage.tokens)} (${Math.round(usage.percent)}%)`;
  }
  if (usage.tokens != null) return formatTokenCount(usage.tokens);
  if (usage.percent != null) return `${Math.round(usage.percent)}%`;
  return "";
}

export function contextUsageTone(
  usage: ContextUsage | undefined,
): "text" | "warning" | "error" {
  if (!usage) return "text";
  const tokens = usage.tokens ?? 0;
  const percent = usage.percent ?? 0;
  if (percent >= CONTEXT_ERROR_PERCENT || tokens >= CONTEXT_ERROR_TOKENS) {
    return "error";
  }
  if (percent >= CONTEXT_WARN_PERCENT || tokens >= CONTEXT_WARN_TOKENS) {
    return "warning";
  }
  return "text";
}

export function computeBranchCost(entries: readonly SessionEntry[]): number {
  let total = 0;
  for (const entry of entries) {
    let cost: number | undefined;
    if (entry.type === "usage") {
      cost = entry.usage?.cost?.total;
    } else if (entry.type === "compaction" || entry.type === "branch_summary") {
      cost = entry.usage?.cost?.total;
    } else if (entry.type === "message") {
      const message = entry.message;
      if (message.role === "assistant" || message.role === "toolResult") {
        cost = message.usage?.cost?.total;
      }
    }
    if (typeof cost === "number" && Number.isFinite(cost)) {
      total += cost;
    }
  }
  return total;
}

function displayPath(path: string): string {
  if (path === HOME_DIRECTORY) return "~";
  return path.startsWith(`${HOME_DIRECTORY}/`)
    ? `~${path.slice(HOME_DIRECTORY.length)}`
    : path;
}

const stripAnsi = (text: string): string =>
  text
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b_[^\x07]*\x07/g, "");

function isBorder(line: string): boolean {
  const plain = stripAnsi(line);
  return /^─+$/.test(plain) || /^─*\s*[↑↓]\s+\d+\s+more\s*─*$/.test(plain);
}

function bottomBorderIndex(lines: readonly string[]): number {
  for (let index = lines.length - 1; index > 0; index--) {
    if (isBorder(lines[index] ?? "")) return index;
  }
  return Math.max(0, lines.length - 1);
}

function scrollLabel(line: string): string | undefined {
  return stripAnsi(line).match(/([↑↓]\s+\d+\s+more)/)?.[1];
}

function alignStatus(left: string, right: string, width: number): string {
  let leftText = left;
  let rightText = right;

  if (visibleWidth(rightText) >= width - 1) {
    leftText = "";
    rightText = truncateToWidth(rightText, width - 1, "…");
  } else {
    leftText = truncateToWidth(
      leftText,
      Math.max(0, width - visibleWidth(rightText) - 1),
      "…",
    );
  }

  const padding = " ".repeat(
    Math.max(1, width - visibleWidth(leftText) - visibleWidth(rightText)),
  );
  return truncateToWidth(leftText + padding + rightText, width, "");
}

class StatusEditor extends CustomEditor {
  private readonly ctx: ExtensionContext;
  private readonly getGitBranch: () => string | null;
  private costCache?: {
    sessionId: string;
    leafId: string | null;
    entryCount: number;
    cost: number;
  };

  constructor(
    tui: TUI,
    editorTheme: EditorTheme,
    keybindings: KeybindingsManager,
    ctx: ExtensionContext,
    getGitBranch: () => string | null,
  ) {
    super(tui, editorTheme, keybindings, { paddingX: 1 });
    this.ctx = ctx;
    this.getGitBranch = getGitBranch;
  }

  private getBranchCost(): number {
    const sessionManager = this.ctx.sessionManager;
    const sessionId = sessionManager.getSessionId();
    const leafId = sessionManager.getLeafId();
    const entryCount = sessionManager.getEntries().length;
    if (
      this.costCache &&
      this.costCache.sessionId === sessionId &&
      this.costCache.leafId === leafId &&
      this.costCache.entryCount === entryCount
    ) {
      return this.costCache.cost;
    }
    const cost = computeBranchCost(sessionManager.getBranch());
    this.costCache = { sessionId, leafId, entryCount, cost };
    return cost;
  }

  override setPaddingX(_padding: number): void {
    super.setPaddingX(1);
  }

  override render(width: number): string[] {
    const base = super.render(Math.max(1, width));
    const bottom = bottomBorderIndex(base);
    const theme = this.ctx.ui.theme;
    const model = this.ctx.model?.id ?? "no model";
    const thinking = this.ctx.thinkingLevel;
    const usage = this.ctx.getContextUsage();
    const context = formatContextUsage(usage);
    const contextForeground = contextUsageTone(usage);

    const cost = this.getBranchCost();
    const delimiter = " ";
    const modelLabel = theme.fg(
      "text",
      thinking ? `${model} (${thinking})` : model,
    );
    const usageLabel = context ? theme.fg(contextForeground, context) : "";
    const costLabel = theme.fg("text", `$${cost.toFixed(2)}`);
    const viewportLabel = [
      scrollLabel(base[0] ?? ""),
      scrollLabel(base[bottom] ?? ""),
    ].filter(Boolean).join(delimiter);
    const gitBranch = this.getGitBranch();
    const leftLabel = [
      gitBranch ? theme.fg("accent", gitBranch) : "",
      this.ctx.cwd ? theme.fg("text", displayPath(this.ctx.cwd)) : "",
      viewportLabel ? theme.fg("dim", viewportLabel) : "",
    ].filter(Boolean).join(delimiter);
    const rightLabel = [
      modelLabel,
      usageLabel,
      costLabel,
    ].filter(Boolean).join(delimiter);
    const status = alignStatus(` ${leftLabel}`, `${rightLabel} `, width);
    const filledStatus = status.replace(
      /\x1b\[0m/g,
      `\x1b[0m${theme.getBgAnsi("toolPendingBg")}`,
    );
    const statusLine = theme.bg(
      "toolPendingBg",
      filledStatus + " ".repeat(Math.max(0, width - visibleWidth(status))),
    );

    const promptLines = base.slice(1, bottom).map((line) => {
      const promptLine = truncateToWidth(line, width, "");
      const filledPromptLine = promptLine.replace(
        /\x1b\[0m/g,
        `\x1b[0m${theme.getBgAnsi("userMessageBg")}`,
      );
      return theme.bg(
        "userMessageBg",
        filledPromptLine + " ".repeat(Math.max(0, width - visibleWidth(promptLine))),
      );
    });
    const autocompleteLines = base.slice(bottom + 1).map((line) =>
      truncateToWidth(line, width, ""),
    );

    const promptSpacer = theme.bg("userMessageBg", " ".repeat(width));

    return [
      statusLine,
      promptSpacer,
      ...promptLines,
      ...autocompleteLines,
      promptSpacer,
    ];
  }
}

export default function (pi: ExtensionAPI) {
  pi.registerMarkdownTransformer((markdown) => ` ${markdown}`, {
    messageTypes: ["user"],
  });

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;

    let getGitBranch = (): string | null => null;
    ctx.ui.setFooter((tui, _theme, footerData) => {
      getGitBranch = () => footerData.getGitBranch();
      return {
        render: () => [],
        invalidate: () => {},
        dispose: footerData.onBranchChange(() => tui.requestRender()),
      };
    });
    ctx.ui.setEditorComponent((tui, theme, keybindings) =>
      new StatusEditor(tui, theme, keybindings, ctx, () => getGitBranch()),
    );
  });
}
