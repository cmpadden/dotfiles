import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const HOME_DIR = homedir();

const COMMAND_ALIASES: Readonly<Record<string, string>> = {
  rg: "ripgrep",
};

const SIMPLE_WRAPPERS = new Set([
  "command",
  "builtin",
  "noglob",
  "nohup",
  "time",
  "exec",
  "!",
]);

const SUBCOMMAND_TOOLS = new Set([
  "git",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "cargo",
  "go",
  "docker",
  "kubectl",
  "gh",
  "wt",
  "make",
  "brew",
  "stow",
  "pi",
  "uv",
  "uvx",
  "pre-commit",
  "systemctl",
  "tmux",
]);

const SHELL_SETUP_BUILTINS = new Set(["set", "export", "unset", "declare", "local", "readonly", "shopt"]);
const SKIP_CLOSING_KEYWORDS = new Set(["then", "do", "done", "fi", "else", "esac", "in"]);
const PREFIX_KEYWORDS = new Set(["if", "elif", "while", "until"]);

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

interface ShellWord {
  value: string;
  quoted: boolean;
  startsQuoted: boolean;
}

type ShellToken =
  | { kind: "op"; value: ";" | "|" }
  | { kind: "word"; word: ShellWord };

interface ShellSegment {
  separatorBefore?: ";" | "|";
  words: ShellWord[];
}

/** Tokenize a bash command string into statement/pipe segments, ignoring heredoc bodies & comments. */
function parseShellSegments(command: string): ShellSegment[] {
  const tokens: ShellToken[] = [];
  let i = 0;
  const n = command.length;
  let pendingHeredocs: string[] = [];

  const skipHeredocBodies = (): void => {
    while (pendingHeredocs.length > 0 && i < n) {
      const delimiter = pendingHeredocs.shift()!;
      while (i < n) {
        const lineEnd = command.indexOf("\n", i);
        const line = lineEnd === -1 ? command.slice(i) : command.slice(i, lineEnd);
        i = lineEnd === -1 ? n : lineEnd + 1;
        if (line.trim() === delimiter) break;
      }
    }
  };

  while (i < n) {
    const ch = command[i]!;

    // Horizontal whitespace
    if (ch === " " || ch === "\t" || ch === "\r") {
      i++;
      continue;
    }

    // Newline separates statements and consumes pending heredoc bodies
    if (ch === "\n") {
      tokens.push({ kind: "op", value: ";" });
      i++;
      if (pendingHeredocs.length > 0) {
        skipHeredocBodies();
      }
      continue;
    }

    // Comment to end of line
    if (ch === "#") {
      while (i < n && command[i] !== "\n") i++;
      continue;
    }

    // Operators
    if (ch === ";") {
      tokens.push({ kind: "op", value: ";" });
      i += command[i + 1] === ";" ? 2 : 1;
      continue;
    }
    if (ch === "|") {
      if (command[i + 1] === "|") {
        tokens.push({ kind: "op", value: ";" });
        i += 2;
      } else {
        tokens.push({ kind: "op", value: "|" });
        i += command[i + 1] === "&" ? 2 : 1;
      }
      continue;
    }
    if (ch === "&") {
      if (command[i + 1] === "&") {
        tokens.push({ kind: "op", value: ";" });
        i += 2;
      } else if (command[i + 1] === ">") {
        // &> or &>> redirection
        tokens.push({
          kind: "word",
          word: { value: command[i + 2] === ">" ? "&>>" : "&>", quoted: false, startsQuoted: false },
        });
        i += command[i + 2] === ">" ? 3 : 2;
      } else {
        tokens.push({ kind: "op", value: ";" });
        i++;
      }
      continue;
    }

    // Grouping delimiters act as soft statement boundaries
    if (ch === "(" || ch === ")" || ch === "{" || ch === "}") {
      i++;
      continue;
    }

    // Heredoc operator << or <<-
    if (ch === "<" && command[i + 1] === "<" && command[i + 2] !== "<") {
      i += 2;
      if (command[i] === "-") i++;
      while (i < n && (command[i] === " " || command[i] === "\t")) i++;
      let delim = "";
      while (i < n && !/[\s;|&<>()]/.test(command[i]!)) {
        const dc = command[i]!;
        if (dc === "'" || dc === '"') {
          i++;
          while (i < n && command[i] !== dc) {
            delim += command[i]!;
            i++;
          }
          if (i < n) i++;
        } else if (dc === "\\" && i + 1 < n) {
          delim += command[i + 1]!;
          i += 2;
        } else {
          delim += dc;
          i++;
        }
      }
      if (delim) pendingHeredocs.push(delim);
      continue;
    }

    // Standalone redirection tokens: <, >, >>, 2>&1, etc.
    if (ch === "<" || ch === ">") {
      let redir = ch;
      i++;
      if (i < n && (command[i] === ch || command[i] === "&" || command[i] === "|")) {
        redir += command[i]!;
        i++;
      }
      if (redir.endsWith("&")) {
        while (i < n && /[0-9-]/.test(command[i]!)) {
          redir += command[i]!;
          i++;
        }
      }
      tokens.push({ kind: "word", word: { value: redir, quoted: false, startsQuoted: false } });
      continue;
    }

    // Read a word (may contain single/double quotes and escapes)
    let word = "";
    let quoted = false;
    const startsQuoted = command[i] === "'" || command[i] === '"';
    while (i < n) {
      const c = command[i]!;
      if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === ";" || c === "|" || c === "&" || c === "(" || c === ")") {
        break;
      }
      if (c === "<" || c === ">") {
        // Attach fd prefix like 2> or 2>&1
        if (/^\d+$/.test(word)) {
          word += c;
          i++;
          if (i < n && (command[i] === c || command[i] === "&")) {
            word += command[i]!;
            i++;
          }
          if (word.endsWith("&")) {
            while (i < n && /[0-9-]/.test(command[i]!)) {
              word += command[i]!;
              i++;
            }
          }
          break;
        }
        break;
      }
      if (c === "'") {
        quoted = true;
        i++;
        while (i < n && command[i] !== "'") {
          word += command[i]!;
          i++;
        }
        if (i < n) i++;
        continue;
      }
      if (c === '"') {
        quoted = true;
        i++;
        while (i < n && command[i] !== '"') {
          if (command[i] === "\\" && i + 1 < n) {
            word += command[i + 1]!;
            i += 2;
          } else {
            word += command[i]!;
            i++;
          }
        }
        if (i < n) i++;
        continue;
      }
      if (c === "\\" && i + 1 < n) {
        if (command[i + 1] === "\n") {
          i += 2;
          continue;
        }
        word += command[i + 1]!;
        i += 2;
        continue;
      }
      word += c;
      i++;
    }

    if (word.length > 0) {
      tokens.push({ kind: "word", word: { value: word, quoted, startsQuoted } });
    }
  }

  const segments: ShellSegment[] = [];
  let current: ShellSegment = { words: [] };

  for (const token of tokens) {
    if (token.kind === "op") {
      if (current.words.length > 0) {
        segments.push(current);
        current = { separatorBefore: token.value, words: [] };
      } else if (segments.length > 0) {
        current.separatorBefore = token.value;
      }
    } else {
      current.words.push(token.word);
    }
  }
  if (current.words.length > 0) {
    segments.push(current);
  }

  return segments;
}

function isRedirectionToken(value: string): boolean {
  return /^(?:\d+)?(?:>>?|<<?|<&|>&|&>>?)(?:&(?:\d+|-))?$/.test(value);
}

function redirectionTakesTarget(value: string): boolean {
  return /^(?:\d+)?(?:>>?|<<?|&>>?)$/.test(value);
}

function normalizeCommandName(raw: string): string {
  const base = raw.includes("/") ? basename(raw) : raw;
  return COMMAND_ALIASES[base] ?? base;
}

/** Extract the effective command name and remaining words from a simple command segment. */
function extractCommand(words: ShellWord[]): { cmd: string; rest: string[]; isSetup: boolean } | null {
  // Filter out redirections and their targets
  const filtered: ShellWord[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (!w.quoted && isRedirectionToken(w.value)) {
      if (redirectionTakesTarget(w.value)) i++; // skip target filename
      continue;
    }
    filtered.push(w);
  }

  let idx = 0;
  while (idx < filtered.length) {
    const w = filtered[idx]!;
    if (!w.quoted && (SKIP_CLOSING_KEYWORDS.has(w.value) || PREFIX_KEYWORDS.has(w.value))) {
      idx++;
      continue;
    }
    if (!w.startsQuoted && ENV_ASSIGNMENT_RE.test(w.value)) {
      idx++;
      continue;
    }
    if (!w.quoted && SIMPLE_WRAPPERS.has(w.value)) {
      idx++;
      continue;
    }
    if (!w.quoted && w.value === "rtk") {
      idx++;
      while (idx < filtered.length && !filtered[idx]!.quoted && filtered[idx]!.value.startsWith("-")) {
        idx++;
      }
      if (idx < filtered.length && !filtered[idx]!.quoted && filtered[idx]!.value === "proxy") {
        idx++;
      }
      continue;
    }
    if (!w.quoted && w.value === "env") {
      idx++;
      while (idx < filtered.length) {
        const next = filtered[idx]!;
        if (!next.quoted && (next.value === "-u" || next.value === "-C")) {
          idx += 2;
          continue;
        }
        if ((!next.quoted && next.value.startsWith("-")) || (!next.startsQuoted && ENV_ASSIGNMENT_RE.test(next.value))) {
          idx++;
          continue;
        }
        break;
      }
      continue;
    }
    if (!w.quoted && w.value === "sudo") {
      idx++;
      while (idx < filtered.length) {
        const next = filtered[idx]!;
        if (!next.quoted && (next.value === "-u" || next.value === "-g" || next.value === "-C")) {
          idx += 2;
          continue;
        }
        if (!next.quoted && next.value.startsWith("-")) {
          idx++;
          continue;
        }
        break;
      }
      continue;
    }
    if (!w.quoted && w.value === "timeout") {
      idx++;
      while (idx < filtered.length && !filtered[idx]!.quoted && filtered[idx]!.value.startsWith("-")) {
        idx++;
      }
      // Skip duration argument
      if (idx < filtered.length) idx++;
      continue;
    }
    if (!w.quoted && w.value === "nice") {
      idx++;
      while (idx < filtered.length) {
        const next = filtered[idx]!;
        if (!next.quoted && next.value === "-n") {
          idx += 2;
          continue;
        }
        if (!next.quoted && next.value.startsWith("-")) {
          idx++;
          continue;
        }
        break;
      }
      continue;
    }
    break;
  }

  if (idx >= filtered.length) return null;

  const cmdWord = filtered[idx]!.value;
  // Skip bare `for var in ...` loop headers when nothing else follows
  if (!filtered[idx]!.quoted && cmdWord === "for") {
    return null;
  }

  const isSetup = !filtered[idx]!.quoted && SHELL_SETUP_BUILTINS.has(cmdWord);
  const cmd = normalizeCommandName(cmdWord);
  const rest = filtered.slice(idx + 1).map((w) => w.value);
  return { cmd, rest, isSetup };
}

function firstSubcommand(cmd: string, rest: string[]): string | undefined {
  if (!SUBCOMMAND_TOOLS.has(cmd)) return undefined;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--") break;
    // Flags that consume the following argument (e.g. git -C dir status)
    if (cmd === "git" && (arg === "-C" || arg === "-c" || arg === "--git-dir" || arg === "--work-tree")) {
      i++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    if (/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,23}$/.test(arg)) {
      return arg;
    }
    break;
  }
  return undefined;
}

/**
 * Condense a shell command into ultra-minimal pipeline topology:
 * - Multi-command pipelines: `git; git | head; ls; ripgrep | head`
 * - Single command: `git status`, `make lint`, `ripgrep`
 */
export function summarizeBashCommand(command: string | undefined): string {
  if (typeof command !== "string" || command.trim() === "") return "...";

  const segments = parseShellSegments(command);
  const rawExtracted: Array<{ sep?: ";" | "|"; cmd: string; rest: string[]; isSetup: boolean }> = [];

  for (const segment of segments) {
    const item = extractCommand(segment.words);
    if (!item) continue;
    rawExtracted.push({ sep: segment.separatorBefore, cmd: item.cmd, rest: item.rest, isSetup: item.isSetup });
  }

  // Drop shell-setup builtins (`set -e`, `export FOO=1`, ...) when real commands follow
  const nonSetup = rawExtracted.filter((e) => !e.isSetup);
  const extracted = nonSetup.length > 0 ? nonSetup : rawExtracted;

  if (extracted.length === 0) {
    const singleLine = command.trim().replace(/\s+/g, " ");
    return singleLine || "...";
  }

  if (extracted.length === 1) {
    const only = extracted[0]!;
    const sub = firstSubcommand(only.cmd, only.rest);
    return sub ? `${only.cmd} ${sub}` : only.cmd;
  }

  let out = extracted[0]!.cmd;
  for (let i = 1; i < extracted.length; i++) {
    const entry = extracted[i]!;
    const sepStr = entry.sep === "|" ? " | " : "; ";
    out += sepStr + entry.cmd;
  }
  return out;
}

function shortenHome(p: string): string {
  if (p === HOME_DIR) return "~";
  return p.startsWith(`${HOME_DIR}/`) ? `~${p.slice(HOME_DIR.length)}` : p;
}

function toPosix(p: string): string {
  return sep === "/" ? p : p.split(sep).join("/");
}

function cleanPathArg(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
}

/** Split a file path into `{ name: "CHANGELOG.md", dir: "argo-cd/" }`. */
export function splitPathDisplay(rawPath: string | undefined, cwd: string): { name: string; dir: string } {
  if (!rawPath) return { name: "...", dir: "" };

  const expanded = rawPath.startsWith("~/") ? resolve(HOME_DIR, rawPath.slice(2)) : rawPath;
  const abs = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
  const name = basename(abs) || rawPath;
  const parentAbs = dirname(abs);

  const relParent = toPosix(relative(cwd, parentAbs));
  if (relParent === "" || relParent === ".") {
    const cwdName = basename(cwd);
    return { name, dir: cwdName ? `${cwdName}/` : "" };
  }
  if (!relParent.startsWith("..") && !isAbsolute(relParent)) {
    // Keep full relative parent when short; otherwise immediate parent directory
    const dirLabel = relParent.length <= 24 ? relParent : basename(parentAbs);
    return { name, dir: `${dirLabel}/` };
  }

  const shortened = toPosix(shortenHome(parentAbs));
  const dirLabel = shortened.length <= 24 ? shortened : basename(parentAbs);
  return { name, dir: dirLabel ? `${dirLabel}/` : "" };
}

function formatRange(offset: unknown, limit: unknown): string {
  if (offset == null && limit == null) return "";
  const start = offset == null ? 1 : Number(offset);
  if (!Number.isFinite(start)) return "";
  if (limit == null) return `:${start}`;
  const count = Number(limit);
  if (!Number.isFinite(count)) return "";
  const end = start + count - 1;
  return `:${start}-${end}`;
}

function countDiffStats(diff: string): { added: number; removed: number } | undefined {
  let added = 0;
  let removed = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added++;
    else if (line.startsWith("-") && !line.startsWith("---")) removed++;
  }
  if (added === 0 && removed === 0) return undefined;
  return { added, removed };
}

function textFromResult(result: AgentToolResult<unknown> | undefined): string {
  if (!result) return "";
  return result.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n")
    .trim();
}

export interface DiffStats {
  added: number;
  removed: number;
}

export interface ToolSummary {
  displayName: string;
  summary: string;
  context: string;
  diffStats?: DiffStats;
}

export function displayToolName(toolName: string): string {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(toolName);
  if (mcp) return mcp[2]!;
  return toolName;
}

export function toolNameColor(toolName: string): ThemeColor {
  switch (toolName) {
    case "bash":
    case "powershell":
      return "success";
    case "read":
    case "grep":
    case "find":
    case "ls":
      return "accent";
    case "edit":
    case "write":
      return "warning";
    default:
      return "mdLink";
  }
}

export function summarizeTool(
  toolName: string,
  rawArgs: unknown,
  result: AgentToolResult<unknown> | undefined,
  cwd: string,
): ToolSummary {
  const args = (rawArgs && typeof rawArgs === "object" ? rawArgs : {}) as Record<string, unknown>;
  const displayName = displayToolName(toolName);

  if (toolName === "bash" || toolName === "powershell") {
    const cmd = typeof args.command === "string" ? args.command : undefined;
    return {
      displayName,
      summary: summarizeBashCommand(cmd),
      context: "",
    };
  }

  if (toolName === "read") {
    const rawPath = cleanPathArg(args.path ?? args.file_path);
    const { name, dir } = splitPathDisplay(rawPath, cwd);
    const range = formatRange(args.offset, args.limit);
    return {
      displayName,
      summary: `${name}${range}`,
      context: dir,
    };
  }

  if (toolName === "edit") {
    const rawPath = cleanPathArg(args.path ?? args.file_path);
    const { name, dir } = splitPathDisplay(rawPath, cwd);
    const diff = (result?.details as { diff?: unknown } | undefined)?.diff;
    const diffStats = typeof diff === "string" ? countDiffStats(diff) : undefined;
    return {
      displayName,
      summary: name,
      context: dir,
      diffStats,
    };
  }

  if (toolName === "write") {
    const rawPath = cleanPathArg(args.path ?? args.file_path);
    const { name, dir } = splitPathDisplay(rawPath, cwd);
    return {
      displayName,
      summary: name,
      context: dir,
    };
  }

  if (toolName === "grep") {
    const pattern = typeof args.pattern === "string" ? args.pattern : "";
    const rawPath = cleanPathArg(args.path);
    let context = "";
    if (rawPath && rawPath !== ".") {
      context = `${toPosix(shortenHome(rawPath)).replace(/\/+$/, "")}/`;
    }
    return {
      displayName,
      summary: pattern ? `/${pattern}/` : "...",
      context,
    };
  }

  if (toolName === "find") {
    const pattern = typeof args.pattern === "string" ? args.pattern : "";
    const rawPath = cleanPathArg(args.path);
    const context = rawPath && rawPath !== "." ? `${toPosix(shortenHome(rawPath)).replace(/\/+$/, "")}/` : "";
    return {
      displayName,
      summary: pattern || "*",
      context,
    };
  }

  if (toolName === "ls") {
    const rawPath = cleanPathArg(args.path) ?? ".";
    if (rawPath === ".") {
      return { displayName, summary: ".", context: basename(cwd) ? `${basename(cwd)}/` : "" };
    }
    const { name, dir } = splitPathDisplay(rawPath, cwd);
    return { displayName, summary: `${name}/`, context: dir };
  }

  if (toolName === "delegate") {
    const label = typeof args.label === "string" && args.label.trim()
      ? args.label.trim()
      : typeof args.task === "string"
        ? args.task.trim().split("\n")[0] ?? ""
        : "";
    const targetCwd = typeof args.cwd === "string" && args.cwd.trim() ? shortenHome(args.cwd.trim()) : "";
    return {
      displayName,
      summary: label || "...",
      context: targetCwd,
    };
  }

  if (toolName === "desktop") {
    const command = typeof args.command === "string" ? args.command : "";
    const target = typeof args.app === "string"
      ? args.app
      : typeof args.ref === "string"
        ? args.ref
        : typeof args.keys === "string"
          ? args.keys
          : "";
    return {
      displayName,
      summary: command || "...",
      context: target,
    };
  }

  // Generic / MCP fallback
  const mcp = /^mcp__(.+?)__(.+)$/.exec(toolName);
  const context = mcp ? `${mcp[1]!}/` : "";
  const candidateKeys = ["label", "path", "file_path", "command", "query", "url", "name", "id"];
  let summary = "";
  for (const key of candidateKeys) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) {
      summary = value.trim().split("\n")[0]!;
      break;
    }
  }
  if (!summary) {
    const pairs = Object.entries(args)
      .slice(0, 3)
      .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`);
    summary = pairs.join(" ") || "...";
  }
  return { displayName, summary, context };
}

/** Self-explanatory compact duration (`0.2s`, `1.4s`, `12s`, `1m05s`). */
export function formatDuration(ms: number | undefined, isPartial = false): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
  if (isPartial) {
    const totalSeconds = Math.floor(ms / 1000);
    if (totalSeconds < 60) return `${totalSeconds}s`;
    const minutes = Math.floor(totalSeconds / 60);
    return `${minutes}m${String(totalSeconds % 60).padStart(2, "0")}s`;
  }
  const seconds = ms / 1000;
  if (seconds < 10) return `${seconds.toFixed(1)}s`;
  const totalSeconds = Math.round(seconds);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const rem = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m${String(rem).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${String(minutes % 60).padStart(2, "0")}m`;
}

export type ToolRowStatus = "running" | "done" | "failed";

export interface FormattedRowInput {
  toolName: string;
  displayName: string;
  summary: string;
  context: string;
  diffStats?: DiffStats;
  status: ToolRowStatus;
  durationText: string;
  expanded: boolean;
}

export interface GroupLayout {
  padLeft: number;
  nameWidth: number;
  contextWidth: number;
  addedWidth: number;
  removedWidth: number;
  diffWidth: number;
  statusWidth: number;
  durationWidth: number;
  rightGap: number;
  rightBlockWidth: number;
}

export function computeGroupLayout(rows: readonly FormattedRowInput[], width: number, outputPad: number): GroupLayout {
  const padLeft = Math.max(1, outputPad);
  const maxName = rows.reduce((max, r) => Math.max(max, Math.min(10, visibleWidth(r.displayName))), 4);
  const nameWidth = Math.max(4, Math.min(10, maxName));

  const statusWidth = rows.reduce((max, r) => Math.max(max, r.status.length), 4);
  const maxDur = rows.reduce((max, r) => Math.max(max, visibleWidth(r.durationText)), 0);
  const durationWidth = Math.min(7, maxDur);
  const rightGap = durationWidth > 0 ? 2 : 0;
  const rightBlockWidth = statusWidth + rightGap + durationWidth;

  const prefixWidth = padLeft + nameWidth + 2; // pad + name + gutter(2)
  let remaining = width - prefixWidth - 2 - rightBlockWidth - padLeft;

  let addedWidth = 0;
  let removedWidth = 0;
  for (const r of rows) {
    if (!r.diffStats) continue;
    addedWidth = Math.max(addedWidth, `+${r.diffStats.added}`.length);
    removedWidth = Math.max(removedWidth, `-${r.diffStats.removed}`.length);
  }
  let diffWidth = addedWidth > 0 ? addedWidth + 1 + removedWidth : 0;
  if (diffWidth > 0 && remaining < diffWidth + 16) {
    addedWidth = 0;
    removedWidth = 0;
    diffWidth = 0;
  }
  if (diffWidth > 0) {
    remaining -= diffWidth + 2;
  }

  const maxCtx = rows.reduce((max, r) => Math.max(max, visibleWidth(r.context)), 0);
  let contextWidth = 0;
  if (maxCtx > 0 && remaining >= 28) {
    contextWidth = Math.min(24, maxCtx, Math.floor(remaining * 0.35));
  }

  return {
    padLeft,
    nameWidth,
    contextWidth,
    addedWidth,
    removedWidth,
    diffWidth,
    statusWidth,
    durationWidth,
    rightGap,
    rightBlockWidth,
  };
}

export function renderToolRowLine(
  row: FormattedRowInput,
  layout: GroupLayout,
  width: number,
  theme: Theme,
): string {
  const pad = " ".repeat(layout.padLeft);

  // Col 1: tool name (left-aligned within nameWidth)
  const truncatedName = truncateToWidth(theme.fg(toolNameColor(row.toolName), row.displayName), layout.nameWidth, theme.fg("muted", "…"));
  const namePad = " ".repeat(Math.max(0, layout.nameWidth - visibleWidth(truncatedName)));
  const styledName = truncatedName + namePad;

  // Right block: status + gap + right-aligned duration
  const statusPadded = row.status.padEnd(layout.statusWidth, " ");
  const styledStatus =
    row.status === "failed"
      ? theme.fg("error", statusPadded)
      : row.status === "running"
        ? theme.fg("warning", statusPadded)
        : theme.fg("text", statusPadded);

  const durTrunc = layout.durationWidth > 0
    ? truncateToWidth(theme.fg("muted", row.durationText), layout.durationWidth, "")
    : "";
  const durPadded = layout.durationWidth > 0
    ? " ".repeat(Math.max(0, layout.durationWidth - visibleWidth(durTrunc))) + durTrunc
    : "";

  const rightBlock = layout.durationWidth > 0
    ? styledStatus + " ".repeat(layout.rightGap) + durPadded
    : styledStatus;

  const leftPrefix = pad + styledName + "  ";
  const leftPrefixWidth = layout.padLeft + layout.nameWidth + 2;
  const rightTotalWidth = layout.rightBlockWidth + layout.padLeft;

  const middleBudget = Math.max(0, width - leftPrefixWidth - 2 - rightTotalWidth);

  // Build optional right-side metadata columns: [context] [diffStats]
  let metaCols = "";
  let metaWidth = 0;

  if (layout.contextWidth > 0) {
    const ctxText = row.context
      ? truncateToWidth(theme.fg("muted", row.context), layout.contextWidth, theme.fg("muted", "…"))
      : "";
    const ctxPad = " ".repeat(Math.max(0, layout.contextWidth - visibleWidth(ctxText)));
    metaCols += `${ctxText}${ctxPad}`;
    metaWidth += layout.contextWidth;
  }

  if (layout.diffWidth > 0) {
    if (metaWidth > 0) {
      metaCols += "  ";
      metaWidth += 2;
    }
    if (row.diffStats) {
      const addStr = `+${row.diffStats.added}`.padStart(layout.addedWidth, " ");
      const remStr = `-${row.diffStats.removed}`.padStart(layout.removedWidth, " ");
      metaCols += `${theme.fg("toolDiffAdded", addStr)} ${theme.fg("toolDiffRemoved", remStr)}`;
    } else {
      metaCols += " ".repeat(layout.diffWidth);
    }
    metaWidth += layout.diffWidth;
  }

  let middle = "";
  if (metaWidth > 0 && middleBudget > metaWidth + 6) {
    const summaryBudget = middleBudget - metaWidth - 2;
    const summaryText = truncateToWidth(theme.fg("text", row.summary), summaryBudget, theme.fg("muted", " ..."));
    const summaryPad = " ".repeat(Math.max(0, summaryBudget - visibleWidth(summaryText)));
    middle = `${summaryText}${summaryPad}  ${metaCols}`;
  } else {
    const summaryText = truncateToWidth(theme.fg("text", row.summary), middleBudget, theme.fg("muted", " ..."));
    const summaryPad = " ".repeat(Math.max(0, middleBudget - visibleWidth(summaryText)));
    middle = `${summaryText}${summaryPad}`;
  }

  const line = `${leftPrefix}${middle}  ${rightBlock}${pad}`;
  return truncateToWidth(line, width, "");
}

export { textFromResult };
