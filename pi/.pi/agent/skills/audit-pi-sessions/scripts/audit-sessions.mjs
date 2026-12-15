#!/usr/bin/env node
/**
 * Read-only analyzer for Pi coding-agent session JSONL files.
 * Computes cost, context growth, cache misses, system prompt/extension/skill overhead,
 * tool usage, parallelism streaks, bash error hotspots, read re-reads, and large outputs.
 *
 * Emits aggregate metrics and bounded, redacted previews only — never raw prompts or file contents.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_SESSIONS_DIR = path.join(os.homedir(), ".pi", "agent", "sessions");
const LARGE_OUTPUT_BYTES = 20 * 1024;
const FULL_MISS_MIN_PROMPT_TOKENS = 10_000;

const CONTEXT_BUCKETS = [
  { label: "0–50k", min: 0, max: 50_000 },
  { label: "50–100k", min: 50_000, max: 100_000 },
  { label: "100–200k", min: 100_000, max: 200_000 },
  { label: "200–400k", min: 200_000, max: 400_000 },
  { label: "400k+", min: 400_000, max: Infinity },
];

export function parseSince(value, nowMs = Date.now()) {
  if (!value) return null;
  const rel = /^(\d+)([hdw])$/i.exec(value.trim());
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const mult =
      unit === "h" ? 3600_000 : unit === "d" ? 86_400_000 : 7 * 86_400_000;
    return nowMs - n * mult;
  }
  const ts = Date.parse(value);
  if (Number.isNaN(ts)) {
    throw new Error(`Invalid --since value: ${value} (use e.g. 7d, 30d, 24h, or YYYY-MM-DD)`);
  }
  return ts;
}

export function parseArgs(argv, env = process.env, nowMs = Date.now()) {
  const opts = {
    sessionsDir: DEFAULT_SESSIONS_DIR,
    sinceMs: nowMs - 7 * 86_400_000,
    sinceExplicit: false,
    untilMs: null,
    all: false,
    cwdFilters: [],
    sessions: [],
    excludeIds: new Set(),
    excludePaths: new Set(),
    includeCurrent: false,
    top: 10,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    switch (arg) {
      case "--help":
      case "-h":
        opts.help = true;
        break;
      case "--sessions-dir":
        opts.sessionsDir = expandHome(next());
        break;
      case "--since":
        opts.sinceMs = parseSince(next(), nowMs);
        opts.sinceExplicit = true;
        opts.all = false;
        break;
      case "--until": {
        const raw = next();
        const ts = Date.parse(raw);
        if (Number.isNaN(ts)) throw new Error(`Invalid --until value: ${raw}`);
        // If date-only YYYY-MM-DD, make inclusive of the whole day UTC
        opts.untilMs = /^\d{4}-\d{2}-\d{2}$/.test(raw)
          ? ts + 86_400_000 - 1
          : ts;
        break;
      }
      case "--all":
        opts.all = true;
        opts.sinceMs = null;
        break;
      case "--cwd":
        opts.cwdFilters.push(expandHome(next()));
        break;
      case "--session":
        opts.sessions.push(expandHome(next()));
        break;
      case "--exclude":
        opts.excludeIds.add(next());
        break;
      case "--include-current":
        opts.includeCurrent = true;
        break;
      case "--top": {
        const n = Number(next());
        if (!Number.isInteger(n) || n < 1) throw new Error(`Invalid --top value: ${n}`);
        opts.top = n;
        break;
      }
      case "--json":
        opts.json = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!opts.includeCurrent) {
    if (env.PI_SESSION_FILE) opts.excludePaths.add(path.resolve(env.PI_SESSION_FILE));
    if (env.PI_SESSION_ID) opts.excludeIds.add(env.PI_SESSION_ID);
  }

  return opts;
}

function expandHome(p) {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function collapseHome(p) {
  if (!p) return "(unknown)";
  const home = os.homedir();
  if (p === home) return "~";
  if (p.startsWith(`${home}/`)) return `~${p.slice(home.length)}`;
  return p;
}

export function sanitizePreview(str, maxLen = 96) {
  if (!str) return "";
  let s = String(str).replace(/\s+/g, " ").trim();
  // Redact common secret patterns
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]{8,}/gi, "$1<redacted>");
  s = s.replace(/\b(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g, "<redacted>");
  s = s.replace(/(--?(?:token|api[-_]?key|secret|password|auth)\s*[=\s]\s*)([^\s'"]+)/gi, "$1<redacted>");
  if (s.length > maxLen) s = `${s.slice(0, maxLen - 1)}…`;
  return s;
}

function encodeCwdForSessionDir(cwd) {
  const stripped = cwd.replace(/^[\\/]+/, "");
  return `--${stripped.replace(/[\\/:]/g, "-")}--`;
}

export function matchesCwdFilter(cwd, dirName, filters) {
  if (!filters || filters.length === 0) return true;
  const normCwd = cwd ? path.resolve(cwd) : "";
  const lowerCwd = normCwd.toLowerCase();
  const lowerDir = (dirName || "").toLowerCase();
  return filters.some((raw) => {
    const f = raw.trim();
    if (!f) return true;
    const lowerF = f.toLowerCase();
    if (lowerCwd && (lowerCwd === lowerF || lowerCwd.startsWith(`${lowerF}/`) || lowerCwd.includes(lowerF))) {
      return true;
    }
    const encoded = encodeCwdForSessionDir(f).toLowerCase();
    if (lowerDir === encoded || lowerDir.includes(lowerF.replace(/[\\/:]/g, "-"))) {
      return true;
    }
    return false;
  });
}

export function discoverSessions(opts) {
  if (opts.sessions.length > 0) {
    return opts.sessions.map((p) => path.resolve(p));
  }
  if (!fs.existsSync(opts.sessionsDir)) return [];

  const found = [];
  const entries = fs.readdirSync(opts.sessionsDir, { withFileTypes: true });
  for (const dirent of entries) {
    const full = path.join(opts.sessionsDir, dirent.name);
    if (dirent.isFile() && dirent.name.endsWith(".jsonl")) {
      found.push({ filePath: full, dirName: path.basename(opts.sessionsDir) });
      continue;
    }
    if (!dirent.isDirectory()) continue;
    // Fast pre-filter on directory name if cwdFilter looks like an absolute path or substring
    let files;
    try {
      files = fs.readdirSync(full);
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith(".jsonl")) continue;
      const filePath = path.join(full, file);
      if (opts.excludePaths.has(path.resolve(filePath))) continue;
      if ([...opts.excludeIds].some((id) => id && file.includes(id))) continue;
      if (opts.sinceMs != null) {
        try {
          const st = fs.statSync(filePath);
          if (st.mtimeMs < opts.sinceMs) continue;
        } catch {
          continue;
        }
      }
      found.push({ filePath, dirName: dirent.name });
    }
  }
  return found;
}

export function classifyBashCommand(cmd) {
  if (!cmd) return { category: "other", isReadOnly: false, isFileReadAntiPattern: false, isRawGitWorktree: false, isWt: false, isRgOrGrep: false };
  const trimmed = cmd.trim();
  // Strip leading `cd <dir> &&` and env vars like FOO=bar
  let stripped = trimmed;
  while (/^cd\s+(?:'[^']*'|"[^"]*"|\S+)\s*(?:&&|;)\s*/.test(stripped)) {
    stripped = stripped.replace(/^cd\s+(?:'[^']*'|"[^"]*"|\S+)\s*(?:&&|;)\s*/, "");
  }
  stripped = stripped.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)\s+)+/, "");
  const firstSegment = stripped.split(/\s*(?:&&|\|\||;|\n)\s*/)[0] || stripped;
  const firstPipe = firstSegment.split(/\s*\|\s*/)[0] || firstSegment;
  const tokens = firstPipe.trim().split(/\s+/);
  const bin = path.basename(tokens[0] || "");
  // For package runners like `pnpm --filter pkg test` or `pnpm -C dir run lint`, find first non-flag subcommand
  let sub = tokens[1] || "";
  if (["pnpm", "npm", "yarn", "bun", "npx", "uvx", "git", "gh"].includes(bin)) {
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok === "--filter" || tok === "-F" || tok === "-C" || tok === "--dir" || tok === "--prefix") {
        i++; // skip option value
        continue;
      }
      if (tok.startsWith("-")) continue;
      sub = tok;
      break;
    }
  }

  const hasRedirection = /(?:^|[^0-9])>>?(?!&)/.test(trimmed);
  const isRawGitWorktree = /\bgit\s+(?:-C\s+\S+\s+)?worktree\b/.test(trimmed);
  const isWt = bin === "wt" || /(?:&&|;|\|\|)\s*wt\s+/.test(trimmed);
  const isRgOrGrep = bin === "rg" || bin === "grep";

  // Check standalone file-read anti-pattern: command starts with cat/sed/head/tail reading a file
  const isFileReadAntiPattern =
    !hasRedirection &&
    (bin === "cat" ||
      (bin === "sed" && /-n\b/.test(firstPipe)) ||
      bin === "head" ||
      bin === "tail") &&
    tokens.length >= 2 &&
    !firstPipe.includes("<<");

  // Category classification
  let category = "other";
  if (
    bin === "pre-commit" ||
    bin === "shfmt" ||
    bin === "shellcheck" ||
    bin === "stylua" ||
    bin === "eslint" ||
    bin === "prettier" ||
    bin === "biome" ||
    bin === "oxlint" ||
    bin === "ruff" ||
    bin === "tsc" ||
    (bin === "make" && /^(lint|format|check)/i.test(sub)) ||
    /\bpre-commit\b/.test(trimmed) ||
    /\b(?:npm|pnpm|yarn|bun)\s+(?:(?:-F|--filter|-C)\s+\S+\s+)?(?:run\s+)?(?:lint|format|typecheck|check|tsc)\b/.test(trimmed) ||
    /\buvx\s+ruff\b/.test(trimmed)
  ) {
    category = "lint/format";
  } else if (
    bin === "vitest" ||
    bin === "jest" ||
    bin === "pytest" ||
    bin === "luajit" ||
    (bin === "node" && tokens.includes("--test")) ||
    (bin === "npm" && /^(test|t|run|ci|install|i|exec)$/.test(sub)) ||
    (bin === "pnpm" && /^(test|run|build|install|i|exec|vitest|jest)$/.test(sub)) ||
    (bin === "yarn" && /^(test|build|install)$/.test(sub)) ||
    (bin === "bun" && /^(test|run|build)$/.test(sub)) ||
    (bin === "cargo" && /^(test|build|check|clippy)$/.test(sub)) ||
    (bin === "go" && /^(test|build|vet)$/.test(sub)) ||
    (bin === "swift" && /^(build|test)$/.test(sub)) ||
    bin === "make" ||
    bin === "turbo"
  ) {
    category = "test/build";
  } else if (bin === "git") {
    category = "git";
  } else if (bin === "gh") {
    category = "gh";
  } else if (bin === "wt") {
    category = "wt";
  } else if (bin === "rg" || bin === "grep" || bin === "find" || bin === "fd" || bin === "ls" || bin === "tree") {
    category = "search/list";
  } else if (isFileReadAntiPattern) {
    category = "file-read";
  }

  // Read-only detection (conservative: all chained segments must be read-only and no redirection)
  let isReadOnly = false;
  if (!hasRedirection && !trimmed.includes("\n") && !trimmed.includes("<<")) {
    const segments = stripped.split(/\s*(?:&&|\|\||;)\s*/).filter(Boolean);
    isReadOnly = segments.length > 0 && segments.every(isSingleSegmentReadOnly);
  }

  return {
    category,
    isReadOnly,
    isFileReadAntiPattern,
    isRawGitWorktree,
    isWt,
    isRgOrGrep,
  };
}

function isSingleSegmentReadOnly(segment) {
  const firstPipe = segment.split(/\s*\|\s*/)[0] || "";
  const cleaned = firstPipe.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)\s+)+/, "").trim();
  const tokens = cleaned.split(/\s+/);
  const bin = path.basename(tokens[0] || "");
  const sub = tokens[1] || "";
  const sub2 = tokens[2] || "";

  if (["rg", "grep", "find", "fd", "ls", "tree", "pwd", "which", "head", "tail", "cat", "wc", "stat", "file", "readlink", "realpath", "dirname", "basename", "env", "printenv", "echo"].includes(bin)) {
    if (bin === "find" && /\s-(?:delete|exec|execdir|ok)\b/.test(cleaned)) return false;
    return true;
  }
  if (bin === "git") {
    return ["status", "diff", "log", "show", "branch", "rev-parse", "ls-files", "ls-tree", "describe", "tag", "remote", "blame", "shortlog", "merge-base", "cat-file", "check-ignore"].includes(sub) &&
      !(/\s-(?:D|d|m|M|f)\b/.test(cleaned) && sub === "branch");
  }
  if (bin === "gh") {
    if (["pr", "issue", "run", "workflow", "release"].includes(sub)) {
      return ["view", "list", "diff", "checks", "status"].includes(sub2);
    }
    if (sub === "repo" && sub2 === "view") return true;
    return false;
  }
  if (bin === "wt" && sub === "list") return true;
  return false;
}

export function normalizeErrorSignature(toolName, text, cmd = "") {
  const raw = String(text || "");

  if (toolName === "edit") {
    if (/Could not find\b/i.test(raw)) return "edit: oldText not found (exact match drift)";
    if (/Found \d+ occurrences|multiple occurrences|ambiguous/i.test(raw)) return "edit: ambiguous oldText (multiple matches)";
    if (/overlap/i.test(raw)) return "edit: overlapping edits in batch";
    if (/identical|no changes/i.test(raw)) return "edit: replacement identical to original";
    if (/ENOENT|does not exist|not found/i.test(raw)) return "edit: target file not found";
  }

  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // Pick the most informative error line (prefer specific error messages over generic exit codes)
  let chosen =
    lines.find((l) => /(?:^error\b|\berror:|fatal:|FAIL\b|not found|permission denied|unknown (?:flag|command|option)|accepts at most|invalid|cannot\b|no such|ENOENT|EACCES|ambiguous|could not find|parse failed|not logged in)/i.test(l)) ||
    lines.find((l) => /(?:failed|exited with code)/i.test(l)) ||
    lines[0] ||
    "(empty error)";

  // Special-case bare rg/grep exit code 1 with no output
  if (toolName === "bash" && /\b(?:rg|grep)\b/.test(cmd) && /^Command exited with code 1\b/i.test(chosen)) {
    return "rg/grep: exit code 1 (no matches)";
  }

  chosen = chosen
    .replace(/\/Users\/[^/\s]+/g, "~")
    .replace(/[0-9a-f]{7,40}/g, "<hex>")
    .replace(/\b\d{4,}\b/g, "<num>")
    .replace(/\s+/g, " ")
    .trim();

  if (chosen.length > 90) chosen = `${chosen.slice(0, 89)}…`;
  return chosen;
}

function parseProjectInstructions(projectContextText) {
  if (!projectContextText) return [];
  const results = [];
  const re = /<project_instructions\s+path="([^"]+)">([\s\S]*?)<\/project_instructions>/g;
  let match;
  while ((match = re.exec(projectContextText)) !== null) {
    results.push({
      path: match[1],
      chars: match[2].length,
      contentHash: simpleHash(match[2].trim()),
    });
  }
  return results;
}

function parseAdvertisedSkills(skillsText) {
  if (!skillsText) return [];
  const results = [];
  const re = /<skill>\s*<name>([^<]+)<\/name>\s*<description>([\s\S]*?)<\/description>\s*<location>([^<]+)<\/location>\s*<\/skill>/g;
  let match;
  while ((match = re.exec(skillsText)) !== null) {
    results.push({
      name: match[1].trim(),
      descChars: match[2].trim().length,
      location: match[3].trim(),
    });
  }
  return results;
}

function simpleHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

function safeCost(usage) {
  const c = usage?.cost?.total;
  return typeof c === "number" && Number.isFinite(c) ? c : 0;
}

function safeNum(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function entryTimestampMs(entry) {
  if (typeof entry?.message?.timestamp === "number") return entry.message.timestamp;
  if (typeof entry?.timestamp === "string") {
    const ms = Date.parse(entry.timestamp);
    if (!Number.isNaN(ms)) return ms;
  }
  return null;
}

export function analyzeSessionLines(lines, meta = {}) {
  let header = null;
  const entries = [];
  const byId = new Map();

  for (const raw of lines) {
    if (!raw || !raw.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(raw);
    } catch {
      continue;
    }
    if (obj.type === "session" && !header) {
      header = obj;
      continue;
    }
    entries.push(obj);
    if (obj.id) byId.set(obj.id, obj);
  }

  const cwd = header?.cwd || null;
  const headerTs = header?.timestamp ? Date.parse(header.timestamp) : null;
  let firstTs = Number.isNaN(headerTs) ? null : headerTs;
  let lastTs = firstTs;

  for (const e of entries) {
    const ts = entryTimestampMs(e);
    if (ts != null) {
      if (firstTs == null || ts < firstTs) firstTs = ts;
      if (lastTs == null || ts > lastTs) lastTs = ts;
    }
  }

  const result = {
    filePath: meta.filePath || null,
    fileName: meta.filePath ? path.basename(meta.filePath) : meta.fileName || "(memory)",
    dirName: meta.dirName || null,
    sessionId: header?.id || null,
    cwd,
    firstTs,
    lastTs,
    parentCost: 0,
    delegateCost: 0,
    auxCost: 0,
    assistantTurns: 0,
    userTurns: 0,
    compactions: 0,
    branchSummaries: 0,
    contextEdits: 0,
    maxContextTokens: 0,
    turn1InputTokens: null,
    parentTokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    parentCostBreakdown: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    delegateStats: {
      calls: 0,
      errors: 0,
      turns: 0,
      cost: 0,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      byModel: new Map(),
    },
    auxStats: { count: 0, tokens: 0, cost: 0 },
    byModel: new Map(),
    buckets: CONTEXT_BUCKETS.map((b) => ({
      label: b.label,
      turns: 0,
      cost: 0,
      uncachedInputCost: 0,
      eligibleForCache: 0,
      fullMisses: 0,
    })),
    cacheMissCauses: new Map(),
    systemPrompt: {
      hasSystemEntry: false,
      systemMutations: 0,
      sectionChars: new Map(),
      projectInstructions: [],
      duplicateProjectInstructions: [],
      advertisedSkills: [],
      registeredTools: new Map(), // name -> schemaChars
    },
    skillsUsed: new Set(),
    tools: new Map(), // name -> { calls, errors, durationMs, outputBytes }
    bashCategories: new Map(), // cat -> { calls, errors, durationMs, outputBytes }
    bashErrors: new Map(), // sig -> count
    editErrors: new Map(), // sig -> count
    bashHygiene: {
      fileReadAntiPatterns: 0,
      rawGitWorktree: 0,
      wtCalls: 0,
      unboundedRgLarge: 0,
    },
    parallelism: {
      toolTurns: 0,
      singleToolTurns: 0,
      multiToolTurns: 0,
      readOnlyTurns: 0,
      singleReadOnlyTurns: 0,
      multiReadOnlyTurns: 0,
      readOnlyStreaks: [], // lengths >= 3
    },
    reads: {
      total: 0,
      largeReads: 0,
      exactDuplicates: 0,
      overlapping: 0,
      chunkedSlices: 0,
      postEditReads: 0,
      byFile: new Map(), // path -> count
    },
    images: {
      count: 0,
      base64Bytes: 0,
      turnCarryScore: 0, // sum of remaining assistant turns after each image
    },
    largeOutputs: [], // { tool, target, bytes, turnIndex, contextTokens, remainingTurns }
  };

  // Pre-index assistant turn positions to compute remaining turns cleanly
  const assistantEntryIndices = [];
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].type === "message" && entries[i].message?.role === "assistant") {
      assistantEntryIndices.push(i);
    }
  }
  const totalAssistantTurns = assistantEntryIndices.length;

  // Track toolCall metadata by toolCallId
  const toolCallsById = new Map();
  // Track read ranges per file since last edit
  const readHistoryByFile = new Map(); // path -> { editedSinceLastRead: boolean, ranges: Array<{start, end}> }
  // Track current system sections across patches
  const currentSections = new Map();
  let seenFirstSystem = false;
  const hasDelegateUsageEntries = entries.some(
    (e) => e.type === "usage" && e.kind === "delegate",
  );

  // Track branch-local state by entry id for accurate cache-miss attribution & streaks
  const branchStateById = new Map();

  let assistantTurnCounter = 0;

  for (let idx = 0; idx < entries.length; idx++) {
    const entry = entries[idx];
    const parentState = entry.parentId ? branchStateById.get(entry.parentId) : null;
    // Clone shallow branch state to propagate forward
    const state = parentState
      ? { ...parentState }
      : {
          priorAssistantTs: null,
          priorModel: null,
          hadAssistantOnBranch: false,
          lastEventKind: null, // 'user' | 'bash' | 'delegate' | 'tool' | 'compaction' | 'model_change' | 'system_mutation'
          lastEventDurationMs: 0,
          readOnlyStreak: 0,
        };

    const ts = entryTimestampMs(entry);

    if (entry.type === "compaction") {
      result.compactions++;
      if (entry.usage) {
        const c = safeCost(entry.usage);
        result.auxCost += c;
        result.auxStats.count++;
        result.auxStats.cost += c;
        result.auxStats.tokens += safeNum(entry.usage.totalTokens);
      }
      state.hadAssistantOnBranch = false;
      state.lastEventKind = "compaction";
      state.readOnlyStreak = 0;
      if (entry.id) branchStateById.set(entry.id, state);
      continue;
    }

    if (entry.type === "branch_summary") {
      result.branchSummaries++;
      if (entry.usage) {
        const c = safeCost(entry.usage);
        result.auxCost += c;
        result.auxStats.count++;
        result.auxStats.cost += c;
        result.auxStats.tokens += safeNum(entry.usage.totalTokens);
      }
      state.readOnlyStreak = 0;
      if (entry.id) branchStateById.set(entry.id, state);
      continue;
    }

    if (entry.type === "context_edit") {
      result.contextEdits++;
      if (entry.id) branchStateById.set(entry.id, state);
      continue;
    }

    if (entry.type === "usage") {
      const c = safeCost(entry.usage);
      if (entry.kind === "delegate") {
        result.delegateCost += c;
        result.delegateStats.cost += c;
        result.delegateStats.tokens.input += safeNum(entry.usage?.input);
        result.delegateStats.tokens.output += safeNum(entry.usage?.output);
        result.delegateStats.tokens.cacheRead += safeNum(entry.usage?.cacheRead);
        result.delegateStats.tokens.cacheWrite += safeNum(entry.usage?.cacheWrite);
        result.delegateStats.tokens.total += safeNum(entry.usage?.totalTokens);

        const childModel =
          entry.provider && entry.model
            ? `${entry.provider}/${entry.model}`
            : entry.model || "(unknown)";
        const cmRec = getOrInit(result.delegateStats.byModel, childModel, () => ({
          calls: 0,
          turns: 0,
          cost: 0,
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
        }));
        cmRec.cost += c;
        cmRec.input += safeNum(entry.usage?.input);
        cmRec.output += safeNum(entry.usage?.output);
        cmRec.cacheRead += safeNum(entry.usage?.cacheRead);
        cmRec.cacheWrite += safeNum(entry.usage?.cacheWrite);
      } else {
        result.auxCost += c;
        result.auxStats.count++;
        result.auxStats.cost += c;
        result.auxStats.tokens += safeNum(entry.usage?.totalTokens);
      }
      if (entry.id) branchStateById.set(entry.id, state);
      continue;
    }

    if (entry.type === "model_change") {
      state.lastEventKind = "model_change";
      state.hadAssistantOnBranch = false;
      if (entry.id) branchStateById.set(entry.id, state);
      continue;
    }

    if (entry.type !== "message" || !entry.message) {
      if (entry.id) branchStateById.set(entry.id, state);
      continue;
    }

    const msg = entry.message;

    if (msg.role === "system") {
      result.systemPrompt.hasSystemEntry = true;
      if (seenFirstSystem) {
        result.systemPrompt.systemMutations++;
        state.lastEventKind = "system_mutation";
      } else {
        seenFirstSystem = true;
      }
      if (msg.sections && typeof msg.sections === "object") {
        for (const [k, v] of Object.entries(msg.sections)) {
          if (v === null) currentSections.delete(k);
          else if (typeof v === "string") currentSections.set(k, v);
        }
      }
      if (Array.isArray(msg.toolsAdded)) {
        for (const t of msg.toolsAdded) {
          if (t?.name && !result.systemPrompt.registeredTools.has(t.name)) {
            result.systemPrompt.registeredTools.set(t.name, JSON.stringify(t).length);
          }
        }
      }
      if (entry.id) branchStateById.set(entry.id, state);
      continue;
    }

    if (msg.role === "user") {
      result.userTurns++;
      // Check for explicit /skill:<name> invocation or image attachments
      const userContent = Array.isArray(msg.content)
        ? msg.content
        : typeof msg.content === "string"
          ? [{ type: "text", text: msg.content }]
          : [];
      for (const block of userContent) {
        if (block?.type === "text" && typeof block.text === "string") {
          const m = block.text.match(/\/skill:([a-z0-9-]+)/gi);
          if (m) {
            for (const item of m) result.skillsUsed.add(item.slice(7).toLowerCase());
          }
        } else if (block?.type === "image") {
          const remaining = Math.max(0, totalAssistantTurns - assistantTurnCounter);
          result.images.count++;
          result.images.base64Bytes += typeof block.data === "string" ? block.data.length : 0;
          result.images.turnCarryScore += remaining;
        }
      }
      state.lastEventKind = "user";
      state.lastEventDurationMs = 0;
      if (state.readOnlyStreak >= 3) result.parallelism.readOnlyStreaks.push(state.readOnlyStreak);
      state.readOnlyStreak = 0;
      if (entry.id) branchStateById.set(entry.id, state);
      continue;
    }

    if (msg.role === "assistant") {
      assistantTurnCounter++;
      result.assistantTurns++;

      const usage = msg.usage || {};
      const input = safeNum(usage.input);
      const output = safeNum(usage.output);
      const cacheRead = safeNum(usage.cacheRead);
      const cacheWrite = safeNum(usage.cacheWrite);
      const promptTokens = input + cacheRead + cacheWrite;
      const totalTokens = safeNum(usage.totalTokens) || promptTokens + output;
      const cost = safeCost(usage);
      const inputCost = safeNum(usage.cost?.input);
      const outputCost = safeNum(usage.cost?.output);
      const cacheReadCost = safeNum(usage.cost?.cacheRead);
      const cacheWriteCost = safeNum(usage.cost?.cacheWrite);

      if (result.turn1InputTokens === null && promptTokens > 0) {
        result.turn1InputTokens = promptTokens;
      }
      if (promptTokens > result.maxContextTokens) {
        result.maxContextTokens = promptTokens;
      }

      result.parentCost += cost;
      result.parentTokens.input += input;
      result.parentTokens.output += output;
      result.parentTokens.cacheRead += cacheRead;
      result.parentTokens.cacheWrite += cacheWrite;
      result.parentTokens.total += totalTokens;

      result.parentCostBreakdown.input += inputCost;
      result.parentCostBreakdown.output += outputCost;
      result.parentCostBreakdown.cacheRead += cacheReadCost;
      result.parentCostBreakdown.cacheWrite += cacheWriteCost;
      result.parentCostBreakdown.total += cost;

      const modelId = msg.model || "(unknown)";
      const modelRec = getOrInit(result.byModel, modelId, () => ({
        turns: 0,
        cost: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        eligibleForCache: 0,
        fullMisses: 0,
        fullMissCost: 0,
      }));
      modelRec.turns++;
      modelRec.cost += cost;
      modelRec.input += input;
      modelRec.output += output;
      modelRec.cacheRead += cacheRead;
      modelRec.cacheWrite += cacheWrite;

      // Context bucket & cache-miss attribution
      const bucketIdx = CONTEXT_BUCKETS.findIndex(
        (b) => promptTokens >= b.min && promptTokens < b.max,
      );
      const bucket = result.buckets[bucketIdx >= 0 ? bucketIdx : result.buckets.length - 1];
      bucket.turns++;
      bucket.cost += cost;
      bucket.uncachedInputCost += inputCost + cacheWriteCost;

      const sameModel = state.priorModel === modelId;
      const eligibleForCache =
        state.hadAssistantOnBranch &&
        sameModel &&
        promptTokens >= FULL_MISS_MIN_PROMPT_TOKENS &&
        state.lastEventKind !== "compaction" &&
        state.lastEventKind !== "model_change";

      if (eligibleForCache) {
        bucket.eligibleForCache++;
        modelRec.eligibleForCache++;
        if (cacheRead === 0) {
          const missCost = inputCost + cacheWriteCost;
          bucket.fullMisses++;
          modelRec.fullMisses++;
          modelRec.fullMissCost += missCost;

          const gapMs =
            ts != null && state.priorAssistantTs != null
              ? Math.max(0, ts - state.priorAssistantTs)
              : null;
          let cause;
          if (state.lastEventKind === "system_mutation") {
            cause = "after system prompt mutation";
          } else if (state.lastEventKind === "delegate") {
            cause = "after delegate call";
          } else if (state.lastEventKind === "user") {
            cause = gapMs != null && gapMs >= 5 * 60_000 ? "after user reply (≥5m)" : "after user reply (<5m)";
          } else if (state.lastEventKind === "bash" && (state.lastEventDurationMs >= 60_000 || (gapMs != null && gapMs >= 60_000))) {
            cause = "after long bash (≥60s)";
          } else if (gapMs != null && gapMs < 60_000) {
            cause = "mid-loop (<60s)";
          } else {
            cause = "mid-loop (≥60s)";
          }
          const cRec = getOrInit(result.cacheMissCauses, cause, () => ({ count: 0, cost: 0 }));
          cRec.count++;
          cRec.cost += missCost;
        }
      }

      // Inspect tool calls in this assistant turn
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      const toolCalls = blocks.filter((b) => b?.type === "toolCall");

      if (toolCalls.length > 0) {
        result.parallelism.toolTurns++;
        if (toolCalls.length === 1) result.parallelism.singleToolTurns++;
        else result.parallelism.multiToolTurns++;

        let allReadOnly = true;
        for (const tc of toolCalls) {
          const tName = tc.name || "(unknown)";
          const args = tc.arguments || {};
          let bashInfo = null;
          let callReadOnly = false;

          if (["read", "grep", "find", "ls"].includes(tName)) {
            callReadOnly = true;
          } else if (tName === "bash") {
            bashInfo = classifyBashCommand(args.command || "");
            callReadOnly = bashInfo.isReadOnly;
            if (bashInfo.isFileReadAntiPattern) result.bashHygiene.fileReadAntiPatterns++;
            if (bashInfo.isRawGitWorktree) result.bashHygiene.rawGitWorktree++;
            if (bashInfo.isWt) result.bashHygiene.wtCalls++;
          }

          if (!callReadOnly) allReadOnly = false;

          // Track read-level patterns and skill usage
          if (tName === "read" && typeof args.path === "string") {
            const normPath = expandHome(args.path);
            result.reads.total++;
            result.reads.byFile.set(normPath, (result.reads.byFile.get(normPath) || 0) + 1);

            const skillMatch = normPath.match(/\/skills\/([^/]+)\/SKILL\.md$/i);
            if (skillMatch) result.skillsUsed.add(skillMatch[1].toLowerCase());

            const start = typeof args.offset === "number" ? args.offset : 1;
            const end =
              typeof args.limit === "number" ? start + args.limit - 1 : Infinity;

            const hist = readHistoryByFile.get(normPath);
            if (!hist) {
              readHistoryByFile.set(normPath, {
                editedSinceLastRead: false,
                ranges: [{ start, end }],
              });
            } else if (hist.editedSinceLastRead) {
              result.reads.postEditReads++;
              hist.editedSinceLastRead = false;
              hist.ranges = [{ start, end }];
            } else {
              const exact = hist.ranges.some((r) => r.start === start && r.end === end);
              const overlap =
                !exact &&
                hist.ranges.some((r) => Math.max(r.start, start) <= Math.min(r.end, end));
              if (exact) result.reads.exactDuplicates++;
              else if (overlap) result.reads.overlapping++;
              else result.reads.chunkedSlices++;
              hist.ranges.push({ start, end });
            }
          } else if ((tName === "edit" || tName === "write") && typeof args.path === "string") {
            const normPath = expandHome(args.path);
            const hist = readHistoryByFile.get(normPath);
            if (hist) hist.editedSinceLastRead = true;
          }

          if (tc.id) {
            toolCallsById.set(tc.id, {
              name: tName,
              args,
              bashInfo,
              turnIndex: assistantTurnCounter,
              contextTokens: promptTokens,
            });
          }
        }

        if (allReadOnly) {
          result.parallelism.readOnlyTurns++;
          if (toolCalls.length === 1) {
            result.parallelism.singleReadOnlyTurns++;
            state.readOnlyStreak++;
          } else {
            result.parallelism.multiReadOnlyTurns++;
            if (state.readOnlyStreak >= 3) {
              result.parallelism.readOnlyStreaks.push(state.readOnlyStreak);
            }
            state.readOnlyStreak = 0;
          }
        } else {
          if (state.readOnlyStreak >= 3) {
            result.parallelism.readOnlyStreaks.push(state.readOnlyStreak);
          }
          state.readOnlyStreak = 0;
        }
      } else {
        if (state.readOnlyStreak >= 3) {
          result.parallelism.readOnlyStreaks.push(state.readOnlyStreak);
        }
        state.readOnlyStreak = 0;
      }

      state.hadAssistantOnBranch = true;
      state.priorAssistantTs = ts;
      state.priorModel = modelId;
      state.lastEventKind = "assistant";
      state.lastEventDurationMs = 0;
      if (entry.id) branchStateById.set(entry.id, state);
      continue;
    }

    if (msg.role === "toolResult") {
      const tName = msg.toolName || toolCallsById.get(msg.toolCallId)?.name || "(unknown)";
      const callMeta = toolCallsById.get(msg.toolCallId);
      const isError = Boolean(msg.isError);
      const durationMs = safeNum(msg.durationMs) || safeNum(msg.details?.elapsedMs);

      const contentBlocks = Array.isArray(msg.content) ? msg.content : [];
      let textBytes = 0;
      let textSample = "";
      for (const block of contentBlocks) {
        if (block?.type === "text" && typeof block.text === "string") {
          textBytes += Buffer.byteLength(block.text, "utf8");
          if (textSample.length < 400) textSample += block.text.slice(0, 400 - textSample.length);
        } else if (block?.type === "image") {
          const remaining = Math.max(0, totalAssistantTurns - assistantTurnCounter);
          result.images.count++;
          result.images.base64Bytes += typeof block.data === "string" ? block.data.length : 0;
          result.images.turnCarryScore += remaining;
        }
      }

      const tRec = getOrInit(result.tools, tName, () => ({
        calls: 0,
        errors: 0,
        durationMs: 0,
        outputBytes: 0,
      }));
      tRec.calls++;
      if (isError) tRec.errors++;
      tRec.durationMs += durationMs;
      tRec.outputBytes += textBytes;

      if (tName === "bash") {
        const bInfo = callMeta?.bashInfo || classifyBashCommand(callMeta?.args?.command || "");
        const bRec = getOrInit(result.bashCategories, bInfo.category, () => ({
          calls: 0,
          errors: 0,
          durationMs: 0,
          outputBytes: 0,
        }));
        bRec.calls++;
        if (isError) bRec.errors++;
        bRec.durationMs += durationMs;
        bRec.outputBytes += textBytes;

        if (isError) {
          const sig = normalizeErrorSignature("bash", textSample, callMeta?.args?.command || "");
          result.bashErrors.set(sig, (result.bashErrors.get(sig) || 0) + 1);
        }

        if (
          bInfo.isRgOrGrep &&
          textBytes >= LARGE_OUTPUT_BYTES &&
          !/--max-columns\b/.test(callMeta?.args?.command || "")
        ) {
          result.bashHygiene.unboundedRgLarge++;
        }

        state.lastEventKind = "bash";
        state.lastEventDurationMs = Math.max(state.lastEventDurationMs || 0, durationMs);
      } else if (tName === "edit" && isError) {
        const sig = normalizeErrorSignature("edit", textSample);
        result.editErrors.set(sig, (result.editErrors.get(sig) || 0) + 1);
        state.lastEventKind = "tool";
      } else if (tName === "read") {
        if (textBytes >= LARGE_OUTPUT_BYTES) result.reads.largeReads++;
        state.lastEventKind = "tool";
      } else if (tName === "delegate") {
        state.lastEventKind = "delegate";
        state.lastEventDurationMs = Math.max(state.lastEventDurationMs || 0, durationMs);
      } else {
        state.lastEventKind = "tool";
      }

      // Tool-attributed model usage (e.g., delegate child runs).
      // New delegate runs record usage via `pi.appendUsage({ kind: "delegate" })`
      // while keeping `details.usage` for display; avoid double-counting.
      const legacyToolUsage =
        msg.usage || (!hasDelegateUsageEntries ? msg.details?.usage : null);
      if (tName === "delegate" && (hasDelegateUsageEntries || legacyToolUsage)) {
        result.delegateStats.calls++;
        if (isError) result.delegateStats.errors++;
        result.delegateStats.turns += safeNum(msg.details?.turns);

        const childModel = msg.details?.model || "(unknown)";
        const cmRec = getOrInit(result.delegateStats.byModel, childModel, () => ({
          calls: 0,
          turns: 0,
          cost: 0,
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
        }));
        cmRec.calls++;
        cmRec.turns += safeNum(msg.details?.turns);

        if (legacyToolUsage && typeof legacyToolUsage === "object") {
          const c = safeCost(legacyToolUsage);
          result.delegateCost += c;
          result.delegateStats.cost += c;
          result.delegateStats.tokens.input += safeNum(legacyToolUsage.input);
          result.delegateStats.tokens.output += safeNum(legacyToolUsage.output);
          result.delegateStats.tokens.cacheRead += safeNum(legacyToolUsage.cacheRead);
          result.delegateStats.tokens.cacheWrite += safeNum(legacyToolUsage.cacheWrite);
          result.delegateStats.tokens.total += safeNum(legacyToolUsage.totalTokens);
          cmRec.cost += c;
          cmRec.input += safeNum(legacyToolUsage.input);
          cmRec.output += safeNum(legacyToolUsage.output);
          cmRec.cacheRead += safeNum(legacyToolUsage.cacheRead);
          cmRec.cacheWrite += safeNum(legacyToolUsage.cacheWrite);
        }
      } else if (legacyToolUsage && typeof legacyToolUsage === "object") {
        const c = safeCost(legacyToolUsage);
        result.delegateCost += c;
        result.delegateStats.calls++;
        if (isError) result.delegateStats.errors++;
        result.delegateStats.cost += c;
        result.delegateStats.turns += safeNum(msg.details?.turns);
        result.delegateStats.tokens.input += safeNum(legacyToolUsage.input);
        result.delegateStats.tokens.output += safeNum(legacyToolUsage.output);
        result.delegateStats.tokens.cacheRead += safeNum(legacyToolUsage.cacheRead);
        result.delegateStats.tokens.cacheWrite += safeNum(legacyToolUsage.cacheWrite);
        result.delegateStats.tokens.total += safeNum(legacyToolUsage.totalTokens);

        const childModel = msg.details?.model || "(unknown)";
        const cmRec = getOrInit(result.delegateStats.byModel, childModel, () => ({
          calls: 0,
          turns: 0,
          cost: 0,
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
        }));
        cmRec.calls++;
        cmRec.turns += safeNum(msg.details?.turns);
        cmRec.cost += c;
        cmRec.input += safeNum(legacyToolUsage.input);
        cmRec.output += safeNum(legacyToolUsage.output);
        cmRec.cacheRead += safeNum(legacyToolUsage.cacheRead);
        cmRec.cacheWrite += safeNum(legacyToolUsage.cacheWrite);
      }

      // Large tool output tracking (>= 20 KB)
      if (textBytes >= LARGE_OUTPUT_BYTES) {
        const remaining = Math.max(0, totalAssistantTurns - assistantTurnCounter);
        const rawTarget =
          tName === "bash"
            ? callMeta?.args?.command || ""
            : callMeta?.args?.path
              ? collapseHome(expandHome(callMeta.args.path))
              : callMeta?.args?.label || "";
        result.largeOutputs.push({
          fileName: result.fileName,
          tool: tName,
          target: sanitizePreview(rawTarget, 80),
          bytes: textBytes,
          turnIndex: callMeta?.turnIndex || assistantTurnCounter,
          contextTokens: callMeta?.contextTokens || 0,
          remainingTurns: remaining,
        });
      }

      if (entry.id) branchStateById.set(entry.id, state);
      continue;
    }

    if (entry.id) branchStateById.set(entry.id, state);
  }

  // Flush any active read-only streak at leaf entries
  const leafIds = new Set(byId.keys());
  for (const e of entries) {
    if (e.parentId) leafIds.delete(e.parentId);
  }
  for (const leafId of leafIds) {
    const st = branchStateById.get(leafId);
    if (st && st.readOnlyStreak >= 3) {
      result.parallelism.readOnlyStreaks.push(st.readOnlyStreak);
    }
  }

  // Finalize system prompt section snapshot
  for (const [k, v] of currentSections.entries()) {
    result.systemPrompt.sectionChars.set(k, v.length);
  }
  const projInstructions = parseProjectInstructions(currentSections.get("project_context"));
  result.systemPrompt.projectInstructions = projInstructions;
  // Detect duplicate AGENTS.md content within the same session (e.g., Stow symlink)
  const seenHashes = new Map();
  for (const pi of projInstructions) {
    if (seenHashes.has(pi.contentHash)) {
      result.systemPrompt.duplicateProjectInstructions.push([seenHashes.get(pi.contentHash), pi.path]);
    } else {
      seenHashes.set(pi.contentHash, pi.path);
    }
  }
  result.systemPrompt.advertisedSkills = parseAdvertisedSkills(currentSections.get("skills"));

  return result;
}

function getOrInit(map, key, factory) {
  let v = map.get(key);
  if (!v) {
    v = factory();
    map.set(key, v);
  }
  return v;
}

export function aggregateSessions(sessions, topN = 10) {
  const agg = {
    sessionCount: sessions.length,
    firstTs: null,
    lastTs: null,
    parentCost: 0,
    delegateCost: 0,
    auxCost: 0,
    totalCost: 0,
    assistantTurns: 0,
    userTurns: 0,
    compactions: 0,
    branchSummaries: 0,
    contextEdits: 0,
    parentTokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    parentCostBreakdown: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    delegateStats: {
      calls: 0,
      errors: 0,
      turns: 0,
      cost: 0,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      byModel: new Map(),
    },
    auxStats: { count: 0, tokens: 0, cost: 0 },
    byModel: new Map(),
    byCwd: new Map(),
    buckets: CONTEXT_BUCKETS.map((b) => ({
      label: b.label,
      turns: 0,
      cost: 0,
      uncachedInputCost: 0,
      eligibleForCache: 0,
      fullMisses: 0,
    })),
    cacheMissCauses: new Map(),
    tools: new Map(),
    bashCategories: new Map(),
    bashErrors: new Map(),
    bashErrorSessions: new Map(),
    editErrors: new Map(),
    bashHygiene: {
      fileReadAntiPatterns: 0,
      rawGitWorktree: 0,
      wtCalls: 0,
      unboundedRgLarge: 0,
    },
    parallelism: {
      toolTurns: 0,
      singleToolTurns: 0,
      multiToolTurns: 0,
      readOnlyTurns: 0,
      singleReadOnlyTurns: 0,
      multiReadOnlyTurns: 0,
      streakCount: 0,
      streakTotalTurns: 0,
      longestStreaks: [], // { fileName, length }
    },
    reads: {
      total: 0,
      largeReads: 0,
      exactDuplicates: 0,
      overlapping: 0,
      chunkedSlices: 0,
      postEditReads: 0,
      byFile: new Map(),
      maxSingleSession: [], // { fileName, path, count }
    },
    images: {
      count: 0,
      base64Bytes: 0,
      sessions: [], // { fileName, count, base64Bytes, turnCarryScore }
    },
    largeOutputs: [],
    systemOverhead: {
      sessionsWithSystem: 0,
      systemMutations: 0,
      turn1ByCwd: new Map(), // cwd -> { sum, count }
      registeredTools: new Map(), // name -> { sessions, maxChars }
      advertisedSkills: new Map(), // name -> { sessions, descChars, location }
      skillsUsed: new Map(), // name -> sessions
      projectInstructions: new Map(), // path -> { sessions, maxChars }
      duplicateInstructions: new Map(), // "p1 <-> p2" -> count
    },
    topSessions: [],
  };

  for (const s of sessions) {
    if (s.firstTs != null && (agg.firstTs == null || s.firstTs < agg.firstTs)) agg.firstTs = s.firstTs;
    if (s.lastTs != null && (agg.lastTs == null || s.lastTs > agg.lastTs)) agg.lastTs = s.lastTs;

    agg.parentCost += s.parentCost;
    agg.delegateCost += s.delegateCost;
    agg.auxCost += s.auxCost;
    agg.assistantTurns += s.assistantTurns;
    agg.userTurns += s.userTurns;
    agg.compactions += s.compactions;
    agg.branchSummaries += s.branchSummaries;
    agg.contextEdits += s.contextEdits;

    for (const k of Object.keys(agg.parentTokens)) agg.parentTokens[k] += s.parentTokens[k];
    for (const k of Object.keys(agg.parentCostBreakdown)) agg.parentCostBreakdown[k] += s.parentCostBreakdown[k];

    agg.delegateStats.calls += s.delegateStats.calls;
    agg.delegateStats.errors += s.delegateStats.errors;
    agg.delegateStats.turns += s.delegateStats.turns;
    agg.delegateStats.cost += s.delegateStats.cost;
    for (const k of Object.keys(agg.delegateStats.tokens)) {
      agg.delegateStats.tokens[k] += s.delegateStats.tokens[k];
    }
    for (const [m, rec] of s.delegateStats.byModel.entries()) {
      const target = getOrInit(agg.delegateStats.byModel, m, () => ({
        calls: 0, turns: 0, cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
      }));
      target.calls += rec.calls;
      target.turns += rec.turns;
      target.cost += rec.cost;
      target.input += rec.input;
      target.output += rec.output;
      target.cacheRead += rec.cacheRead;
      target.cacheWrite += rec.cacheWrite;
    }

    agg.auxStats.count += s.auxStats.count;
    agg.auxStats.tokens += s.auxStats.tokens;
    agg.auxStats.cost += s.auxStats.cost;

    for (const [m, rec] of s.byModel.entries()) {
      const target = getOrInit(agg.byModel, m, () => ({
        turns: 0, cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
        eligibleForCache: 0, fullMisses: 0, fullMissCost: 0,
      }));
      target.turns += rec.turns;
      target.cost += rec.cost;
      target.input += rec.input;
      target.output += rec.output;
      target.cacheRead += rec.cacheRead;
      target.cacheWrite += rec.cacheWrite;
      target.eligibleForCache += rec.eligibleForCache;
      target.fullMisses += rec.fullMisses;
      target.fullMissCost += rec.fullMissCost;
    }

    const cwdLabel = collapseHome(s.cwd);
    const cwdRec = getOrInit(agg.byCwd, cwdLabel, () => ({
      sessions: 0, turns: 0, parentCost: 0, delegateCost: 0, totalCost: 0,
    }));
    cwdRec.sessions++;
    cwdRec.turns += s.assistantTurns;
    cwdRec.parentCost += s.parentCost;
    cwdRec.delegateCost += s.delegateCost;
    cwdRec.totalCost += s.parentCost + s.delegateCost + s.auxCost;

    for (let i = 0; i < agg.buckets.length; i++) {
      agg.buckets[i].turns += s.buckets[i].turns;
      agg.buckets[i].cost += s.buckets[i].cost;
      agg.buckets[i].uncachedInputCost += s.buckets[i].uncachedInputCost;
      agg.buckets[i].eligibleForCache += s.buckets[i].eligibleForCache;
      agg.buckets[i].fullMisses += s.buckets[i].fullMisses;
    }

    for (const [cause, rec] of s.cacheMissCauses.entries()) {
      const target = getOrInit(agg.cacheMissCauses, cause, () => ({ count: 0, cost: 0 }));
      target.count += rec.count;
      target.cost += rec.cost;
    }

    for (const [t, rec] of s.tools.entries()) {
      const target = getOrInit(agg.tools, t, () => ({ calls: 0, errors: 0, durationMs: 0, outputBytes: 0 }));
      target.calls += rec.calls;
      target.errors += rec.errors;
      target.durationMs += rec.durationMs;
      target.outputBytes += rec.outputBytes;
    }

    for (const [cat, rec] of s.bashCategories.entries()) {
      const target = getOrInit(agg.bashCategories, cat, () => ({ calls: 0, errors: 0, durationMs: 0, outputBytes: 0 }));
      target.calls += rec.calls;
      target.errors += rec.errors;
      target.durationMs += rec.durationMs;
      target.outputBytes += rec.outputBytes;
    }

    for (const [sig, count] of s.bashErrors.entries()) {
      agg.bashErrors.set(sig, (agg.bashErrors.get(sig) || 0) + count);
      agg.bashErrorSessions.set(sig, (agg.bashErrorSessions.get(sig) || 0) + 1);
    }

    for (const [sig, count] of s.editErrors.entries()) {
      agg.editErrors.set(sig, (agg.editErrors.get(sig) || 0) + count);
    }

    agg.bashHygiene.fileReadAntiPatterns += s.bashHygiene.fileReadAntiPatterns;
    agg.bashHygiene.rawGitWorktree += s.bashHygiene.rawGitWorktree;
    agg.bashHygiene.wtCalls += s.bashHygiene.wtCalls;
    agg.bashHygiene.unboundedRgLarge += s.bashHygiene.unboundedRgLarge;

    agg.parallelism.toolTurns += s.parallelism.toolTurns;
    agg.parallelism.singleToolTurns += s.parallelism.singleToolTurns;
    agg.parallelism.multiToolTurns += s.parallelism.multiToolTurns;
    agg.parallelism.readOnlyTurns += s.parallelism.readOnlyTurns;
    agg.parallelism.singleReadOnlyTurns += s.parallelism.singleReadOnlyTurns;
    agg.parallelism.multiReadOnlyTurns += s.parallelism.multiReadOnlyTurns;
    for (const len of s.parallelism.readOnlyStreaks) {
      agg.parallelism.streakCount++;
      agg.parallelism.streakTotalTurns += len;
      agg.parallelism.longestStreaks.push({ fileName: s.fileName, length: len });
    }

    agg.reads.total += s.reads.total;
    agg.reads.largeReads += s.reads.largeReads;
    agg.reads.exactDuplicates += s.reads.exactDuplicates;
    agg.reads.overlapping += s.reads.overlapping;
    agg.reads.chunkedSlices += s.reads.chunkedSlices;
    agg.reads.postEditReads += s.reads.postEditReads;
    for (const [p, cnt] of s.reads.byFile.entries()) {
      const display = collapseHome(p);
      agg.reads.byFile.set(display, (agg.reads.byFile.get(display) || 0) + cnt);
      if (cnt >= 4) {
        agg.reads.maxSingleSession.push({ fileName: s.fileName, path: display, count: cnt });
      }
    }

    if (s.images.count > 0) {
      agg.images.count += s.images.count;
      agg.images.base64Bytes += s.images.base64Bytes;
      agg.images.sessions.push({
        fileName: s.fileName,
        count: s.images.count,
        base64Bytes: s.images.base64Bytes,
        turnCarryScore: s.images.turnCarryScore,
      });
    }

    agg.largeOutputs.push(...s.largeOutputs);

    if (s.turn1InputTokens != null) {
      const t1 = getOrInit(agg.systemOverhead.turn1ByCwd, cwdLabel, () => ({ sum: 0, count: 0 }));
      t1.sum += s.turn1InputTokens;
      t1.count++;
    }
    if (s.systemPrompt.hasSystemEntry) {
      agg.systemOverhead.sessionsWithSystem++;
      agg.systemOverhead.systemMutations += s.systemPrompt.systemMutations;
      for (const [tName, chars] of s.systemPrompt.registeredTools.entries()) {
        const rec = getOrInit(agg.systemOverhead.registeredTools, tName, () => ({ sessions: 0, maxChars: 0 }));
        rec.sessions++;
        if (chars > rec.maxChars) rec.maxChars = chars;
      }
      for (const sk of s.systemPrompt.advertisedSkills) {
        const rec = getOrInit(agg.systemOverhead.advertisedSkills, sk.name, () => ({
          sessions: 0,
          descChars: sk.descChars,
          location: collapseHome(sk.location),
        }));
        rec.sessions++;
      }
      for (const pi of s.systemPrompt.projectInstructions) {
        const disp = collapseHome(pi.path);
        const rec = getOrInit(agg.systemOverhead.projectInstructions, disp, () => ({ sessions: 0, maxChars: 0 }));
        rec.sessions++;
        if (pi.chars > rec.maxChars) rec.maxChars = pi.chars;
      }
      for (const [p1, p2] of s.systemPrompt.duplicateProjectInstructions) {
        const key = `${collapseHome(p1)} <-> ${collapseHome(p2)}`;
        agg.systemOverhead.duplicateInstructions.set(
          key,
          (agg.systemOverhead.duplicateInstructions.get(key) || 0) + 1,
        );
      }
    }
    for (const sk of s.skillsUsed) {
      agg.systemOverhead.skillsUsed.set(sk, (agg.systemOverhead.skillsUsed.get(sk) || 0) + 1);
    }

    agg.topSessions.push({
      fileName: s.fileName,
      cwd: cwdLabel,
      date: s.firstTs ? new Date(s.firstTs).toISOString().slice(0, 10) : "?",
      turns: s.assistantTurns,
      maxContextTokens: s.maxContextTokens,
      compactions: s.compactions,
      parentCost: s.parentCost,
      delegateCost: s.delegateCost,
      totalCost: s.parentCost + s.delegateCost + s.auxCost,
    });
  }

  agg.totalCost = agg.parentCost + agg.delegateCost + agg.auxCost;
  agg.topSessions.sort((a, b) => b.totalCost - a.totalCost);
  agg.topSessions = agg.topSessions.slice(0, topN);

  agg.parallelism.longestStreaks.sort((a, b) => b.length - a.length);
  agg.parallelism.longestStreaks = agg.parallelism.longestStreaks.slice(0, topN);

  agg.reads.maxSingleSession.sort((a, b) => b.count - a.count);
  agg.reads.maxSingleSession = agg.reads.maxSingleSession.slice(0, topN);

  agg.images.sessions.sort((a, b) => b.turnCarryScore - a.turnCarryScore);
  agg.images.sessions = agg.images.sessions.slice(0, topN);

  agg.largeOutputs.sort((a, b) => b.bytes * Math.max(1, b.remainingTurns) - a.bytes * Math.max(1, a.remainingTurns));
  agg.largeOutputs = agg.largeOutputs.slice(0, topN);

  return agg;
}

function fmtUsd(n) {
  return `$${(n || 0).toFixed(2)}`;
}

function fmtPct(num, den) {
  if (!den) return "0.0%";
  return `${((num / den) * 100).toFixed(1)}%`;
}

function fmtTokens(n) {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function fmtKB(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function fmtSec(ms) {
  if (!ms) return "0s";
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)}m`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function cacheHitPct(input, cacheRead, cacheWrite) {
  const den = input + cacheRead + cacheWrite;
  return fmtPct(cacheRead, den);
}

export function formatMarkdown(agg, topN = 10) {
  const out = [];
  const rangeStr =
    agg.firstTs && agg.lastTs
      ? `${new Date(agg.firstTs).toISOString().slice(0, 10)} → ${new Date(agg.lastTs).toISOString().slice(0, 10)}`
      : "n/a";

  out.push(`# Pi Session Audit (${agg.sessionCount} sessions, ${rangeStr})`);
  out.push("");

  if (agg.sessionCount === 0) {
    out.push("No matching sessions found for the requested filters.");
    return out.join("\n");
  }

  // 1. Baseline spend & volume
  const totalToolCalls = [...agg.tools.values()].reduce((s, r) => s + r.calls, 0);
  const totalToolErrors = [...agg.tools.values()].reduce((s, r) => s + r.errors, 0);
  const combinedTokens =
    agg.parentTokens.total + agg.delegateStats.tokens.total + agg.auxStats.tokens;

  out.push("## 1. Baseline Spend & Volume");
  out.push("");
  out.push("| Metric | Parent Sessions | Sub-agents (`delegate`) | Aux (`usage`/`compaction`) | Combined |");
  out.push("| --- | ---: | ---: | ---: | ---: |");
  out.push(`| **Cost** | **${fmtUsd(agg.parentCost)}** | **${fmtUsd(agg.delegateCost)}** | ${fmtUsd(agg.auxCost)} | **${fmtUsd(agg.totalCost)}** |`);
  out.push(`| **Turns** | ${agg.assistantTurns.toLocaleString()} (${agg.userTurns} user) | ${agg.delegateStats.turns.toLocaleString()} (${agg.delegateStats.calls} calls) | ${agg.auxStats.count} | ${(agg.assistantTurns + agg.delegateStats.turns).toLocaleString()} |`);
  out.push(`| **Tool calls / errors** | ${totalToolCalls.toLocaleString()} / ${totalToolErrors} (${fmtPct(totalToolErrors, totalToolCalls)}) | ${agg.delegateStats.calls} / ${agg.delegateStats.errors} failed | — | — |`);
  out.push(`| **Total tokens** | ${fmtTokens(agg.parentTokens.total)} (${fmtTokens(agg.parentTokens.input)} in · ${fmtTokens(agg.parentTokens.cacheRead)} cache · ${fmtTokens(agg.parentTokens.output)} out) | ${fmtTokens(agg.delegateStats.tokens.total)} | ${fmtTokens(agg.auxStats.tokens)} | ${fmtTokens(combinedTokens)} |`);
  out.push(`| **Cache hit rate** | ${cacheHitPct(agg.parentTokens.input, agg.parentTokens.cacheRead, agg.parentTokens.cacheWrite)} | ${cacheHitPct(agg.delegateStats.tokens.input, agg.delegateStats.tokens.cacheRead, agg.delegateStats.tokens.cacheWrite)} | — | — |`);
  out.push("");
  out.push(
    `Parent cost split: **uncached input ${fmtUsd(agg.parentCostBreakdown.input)} (${fmtPct(agg.parentCostBreakdown.input, agg.parentCost)})**, ` +
      `cacheRead ${fmtUsd(agg.parentCostBreakdown.cacheRead)} (${fmtPct(agg.parentCostBreakdown.cacheRead, agg.parentCost)}), ` +
      `cacheWrite ${fmtUsd(agg.parentCostBreakdown.cacheWrite)}, ` +
      `output ${fmtUsd(agg.parentCostBreakdown.output)} (${fmtPct(agg.parentCostBreakdown.output, agg.parentCost)}). ` +
      `Compactions: **${agg.compactions}**, branch summaries: ${agg.branchSummaries}, context edits: ${agg.contextEdits}.`,
  );
  out.push("");

  // By model
  out.push("### By Model (Parent)");
  out.push("");
  out.push("| Model | Turns | Cost | $/Turn | Cache Hit | Full Misses (≥10k ctx) | Full Miss $ |");
  out.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const [m, rec] of [...agg.byModel.entries()].sort((a, b) => b[1].cost - a[1].cost)) {
    const cpt = rec.turns ? rec.cost / rec.turns : 0;
    out.push(
      `| \`${m}\` | ${rec.turns.toLocaleString()} | ${fmtUsd(rec.cost)} | $${cpt.toFixed(3)} | ` +
        `${cacheHitPct(rec.input, rec.cacheRead, rec.cacheWrite)} | ` +
        `${rec.fullMisses}/${rec.eligibleForCache} (${fmtPct(rec.fullMisses, rec.eligibleForCache)}) | ${fmtUsd(rec.fullMissCost)} |`,
    );
  }
  if (agg.delegateStats.byModel.size > 0) {
    out.push("");
    out.push("### By Model (`delegate` Children)");
    out.push("");
    out.push("| Model | Calls | Child Turns | Cost | $/Turn | Cache Hit |");
    out.push("| --- | ---: | ---: | ---: | ---: | ---: |");
    for (const [m, rec] of [...agg.delegateStats.byModel.entries()].sort((a, b) => b[1].cost - a[1].cost)) {
      const cpt = rec.turns ? rec.cost / rec.turns : 0;
      out.push(
        `| \`${m}\` | ${rec.calls} | ${rec.turns.toLocaleString()} | ${fmtUsd(rec.cost)} | $${cpt.toFixed(3)} | ` +
          `${cacheHitPct(rec.input, rec.cacheRead, rec.cacheWrite)} |`,
      );
    }
  }
  out.push("");

  // By repo/cwd
  out.push("### By Working Directory");
  out.push("");
  out.push("| Working Directory | Sessions | Turns | Total Cost | Share |");
  out.push("| --- | ---: | ---: | ---: | ---: |");
  for (const [cwd, rec] of [...agg.byCwd.entries()].sort((a, b) => b[1].totalCost - a[1].totalCost).slice(0, topN)) {
    out.push(`| \`${cwd}\` | ${rec.sessions} | ${rec.turns.toLocaleString()} | ${fmtUsd(rec.totalCost)} | ${fmtPct(rec.totalCost, agg.totalCost)} |`);
  }
  out.push("");

  // Top sessions
  out.push(`### Top ${agg.topSessions.length} Costliest Sessions`);
  out.push("");
  out.push("| Date | Session | CWD | Turns | Max Ctx | Compactions | Total Cost |");
  out.push("| --- | --- | --- | ---: | ---: | ---: | ---: |");
  for (const s of agg.topSessions) {
    const shortName = s.fileName.replace(/\.jsonl$/, "").slice(0, 32);
    out.push(
      `| ${s.date} | \`${shortName}\` | \`${s.cwd}\` | ${s.turns} | ${fmtTokens(s.maxContextTokens)} | ${s.compactions} | **${fmtUsd(s.totalCost)}** |`,
    );
  }
  out.push("");

  // 2. Context growth & cache misses
  out.push("## 2. Context Growth, Cache Misses & Sticky Media");
  out.push("");
  out.push("| Context Bucket | Turns | Total Cost | $/Turn | Uncached Input $ | Full Cache-Miss Rate |");
  out.push("| --- | ---: | ---: | ---: | ---: | ---: |");
  for (const b of agg.buckets) {
    const cpt = b.turns ? b.cost / b.turns : 0;
    out.push(
      `| \`${b.label}\` | ${b.turns.toLocaleString()} | ${fmtUsd(b.cost)} | $${cpt.toFixed(3)} | ${fmtUsd(b.uncachedInputCost)} | ` +
        `${b.fullMisses}/${b.eligibleForCache} (${fmtPct(b.fullMisses, b.eligibleForCache)}) |`,
    );
  }
  out.push("");

  if (agg.cacheMissCauses.size > 0) {
    out.push("**Full cache-miss attribution (turns ≥10k ctx with `cacheRead == 0`):**");
    for (const [cause, rec] of [...agg.cacheMissCauses.entries()].sort((a, b) => b[1].cost - a[1].cost)) {
      out.push(`- ${cause}: **${rec.count}** misses (${fmtUsd(rec.cost)})`);
    }
    out.push("");
  }

  if (agg.images.count > 0) {
    out.push(`**Sticky images/screenshots:** ${agg.images.count} images (${fmtKB(agg.images.base64Bytes)} base64) across ${agg.images.sessions.length} top session(s):`);
    for (const img of agg.images.sessions.slice(0, 5)) {
      out.push(`- \`${img.fileName.slice(0, 32)}\`: ${img.count} images (${fmtKB(img.base64Bytes)}), carry score ${img.turnCarryScore} image-turns`);
    }
    out.push("");
  }

  // 3. System prompt, extensions, and skills overhead
  out.push("## 3. System Prompt, Extension & Skill Overhead");
  out.push("");
  if (agg.systemOverhead.turn1ByCwd.size > 0) {
    const avgLines = [...agg.systemOverhead.turn1ByCwd.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 6)
      .map(([cwd, r]) => `\`${cwd}\`: ~${fmtTokens(r.sum / r.count)} (${r.count} sess)`);
    out.push(`**Avg turn-1 input tokens:** ${avgLines.join(" · ")}`);
    out.push("");
  }
  if (agg.systemOverhead.sessionsWithSystem === 0) {
    out.push("No `role: system` entries recorded in these sessions (older session format).");
    out.push("");
  } else {
    out.push(`System prompt telemetry present in ${agg.systemOverhead.sessionsWithSystem}/${agg.sessionCount} sessions (mid-session system mutations: ${agg.systemOverhead.systemMutations}).`);
    out.push("");

    if (agg.systemOverhead.projectInstructions.size > 0) {
      out.push("**Loaded `AGENTS.md` / project instructions:**");
      for (const [p, rec] of [...agg.systemOverhead.projectInstructions.entries()].sort((a, b) => b[1].maxChars - a[1].maxChars).slice(0, topN)) {
        out.push(`- \`${p}\`: ${rec.maxChars.toLocaleString()} chars (~${fmtTokens(rec.maxChars / 4)} tok) in ${rec.sessions} session(s)`);
      }
      if (agg.systemOverhead.duplicateInstructions.size > 0) {
        out.push("- **Duplicate instructions loaded in same session:**");
        for (const [pair, cnt] of agg.systemOverhead.duplicateInstructions.entries()) {
          out.push(`  - \`${pair}\` (${cnt} session(s))`);
        }
      }
      out.push("");
    }

    const zeroUseTools = [];
    for (const [tName, rec] of agg.systemOverhead.registeredTools.entries()) {
      const actual = agg.tools.get(tName)?.calls || 0;
      if (actual === 0) zeroUseTools.push({ name: tName, sessions: rec.sessions, chars: rec.maxChars });
    }
    if (zeroUseTools.length > 0) {
      out.push("**Zero-use registered tools (paid on every turn):**");
      for (const t of zeroUseTools.sort((a, b) => b.chars - a.chars)) {
        out.push(`- \`${t.name}\`: ${t.chars.toLocaleString()} schema chars (~${fmtTokens(t.chars / 4)} tok), loaded in ${t.sessions} session(s), **0 calls**`);
      }
      out.push("");
    }

    if (agg.systemOverhead.advertisedSkills.size > 0) {
      const used = [];
      const unused = [];
      for (const [skName, rec] of agg.systemOverhead.advertisedSkills.entries()) {
        const usedSessions = agg.systemOverhead.skillsUsed.get(skName.toLowerCase()) || 0;
        if (usedSessions > 0) used.push({ name: skName, usedSessions, ...rec });
        else unused.push({ name: skName, ...rec });
      }
      out.push(`**Skills:** ${used.length} used, ${unused.length} advertised with 0 reads/invocations.`);
      if (used.length > 0) {
        out.push(`- Used: ${used.sort((a, b) => b.usedSessions - a.usedSessions).map((s) => `\`${s.name}\` (${s.usedSessions} sess)`).join(", ")}`);
      }
      if (unused.length > 0) {
        out.push(`- Unused: ${unused.sort((a, b) => b.sessions - a.sessions || b.descChars - a.descChars).map((s) => `\`${s.name}\` (${s.descChars} chars, ${s.sessions} sess)`).join(", ")}`);
      }
      out.push("");
    }
  }

  // 4. Tool usage & bash breakdown
  out.push("## 4. Tool Usage, Bash Categories & Error Hotspots");
  out.push("");
  out.push("| Tool | Calls | Errors | Error % | Wall Time | Output |");
  out.push("| --- | ---: | ---: | ---: | ---: | ---: |");
  for (const [t, rec] of [...agg.tools.entries()].sort((a, b) => b[1].calls - a[1].calls)) {
    out.push(`| \`${t}\` | ${rec.calls.toLocaleString()} | ${rec.errors} | ${fmtPct(rec.errors, rec.calls)} | ${fmtSec(rec.durationMs)} | ${fmtKB(rec.outputBytes)} |`);
  }
  out.push("");

  if (agg.bashCategories.size > 0) {
    out.push("### Bash Breakdown");
    out.push("");
    out.push("| Category | Calls | Errors | Error % | Wall Time | Output |");
    out.push("| --- | ---: | ---: | ---: | ---: | ---: |");
    for (const [cat, rec] of [...agg.bashCategories.entries()].sort((a, b) => b[1].calls - a[1].calls)) {
      out.push(`| \`${cat}\` | ${rec.calls.toLocaleString()} | ${rec.errors} | ${fmtPct(rec.errors, rec.calls)} | ${fmtSec(rec.durationMs)} | ${fmtKB(rec.outputBytes)} |`);
    }
    out.push("");
    out.push(
      `Bash hygiene: standalone file-read anti-patterns (\`cat\`/\`sed -n\`/\`head\`/\`tail\`): **${agg.bashHygiene.fileReadAntiPatterns}** · ` +
        `\`wt\` calls: **${agg.bashHygiene.wtCalls}** vs raw \`git worktree\`: **${agg.bashHygiene.rawGitWorktree}** · ` +
        `unbounded \`rg\`/\`grep\` ≥20 KB: **${agg.bashHygiene.unboundedRgLarge}**.`,
    );
    out.push("");
  }

  if (agg.bashErrors.size > 0) {
    out.push("### Top Recurring Bash Errors");
    out.push("");
    for (const [sig, cnt] of [...agg.bashErrors.entries()].sort((a, b) => b[1] - a[1]).slice(0, topN)) {
      const sessCnt = agg.bashErrorSessions.get(sig) || 1;
      out.push(`- **${cnt}×** (${sessCnt} sess): \`${sig}\``);
    }
    out.push("");
  }

  if (agg.editErrors.size > 0) {
    out.push("### Top Edit Errors");
    out.push("");
    for (const [sig, cnt] of [...agg.editErrors.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)) {
      out.push(`- **${cnt}×**: \`${sig}\``);
    }
    out.push("");
  }

  // 5. Parallelism, Read re-reads, and Large Outputs
  out.push("## 5. Parallelism, Re-Reads & Large Output Bloat");
  out.push("");
  out.push(
    `- **Turn batching:** ${agg.parallelism.multiToolTurns}/${agg.parallelism.toolTurns} tool turns batched (**${fmtPct(agg.parallelism.multiToolTurns, agg.parallelism.toolTurns)}**); ` +
      `${agg.parallelism.singleReadOnlyTurns}/${agg.parallelism.readOnlyTurns} pure read-only turns were single-call (**${fmtPct(agg.parallelism.singleReadOnlyTurns, agg.parallelism.readOnlyTurns)}**).`,
  );
  if (agg.parallelism.streakCount > 0) {
    const worst = agg.parallelism.longestStreaks
      .slice(0, 5)
      .map((s) => `${s.length} turns (\`${s.fileName.slice(0, 24)}\`)`)
      .join(", ");
    out.push(
      `- **Single read-only streaks (≥3 consecutive):** **${agg.parallelism.streakCount}** streaks totaling **${agg.parallelism.streakTotalTurns}** turns (worst: ${worst}).`,
    );
  }
  out.push(
    `- **\`read\` efficiency:** ${agg.reads.total} total calls · large (≥20 KB): ${agg.reads.largeReads} · ` +
      `same-file unmodified re-reads: **${agg.reads.exactDuplicates}** exact dup, **${agg.reads.overlapping}** overlapping, ${agg.reads.chunkedSlices} chunked slices (${agg.reads.postEditReads} post-edit verifications).`,
  );
  if (agg.reads.maxSingleSession.length > 0) {
    const topReads = agg.reads.maxSingleSession
      .slice(0, 5)
      .map((r) => `\`${r.path}\` (${r.count}× in \`${r.fileName.slice(0, 20)}\`)`)
      .join(", ");
    out.push(`- **Most re-read files in one session:** ${topReads}`);
  }
  out.push("");

  if (agg.largeOutputs.length > 0) {
    out.push(`### Largest Context-Bloating Tool Outputs (≥${fmtKB(LARGE_OUTPUT_BYTES)}, ranked by size × remaining turns)`);
    out.push("");
    out.push("| Session | Turn | Tool | Output | Rem. Turns | Preview |");
    out.push("| --- | ---: | --- | ---: | ---: | --- |");
    for (const lo of agg.largeOutputs) {
      out.push(
        `| \`${lo.fileName.slice(0, 24)}\` | ${lo.turnIndex} | \`${lo.tool}\` | ${fmtKB(lo.bytes)} | ${lo.remainingTurns} | \`${lo.target.replace(/\|/g, "\\|")}\` |`,
      );
    }
    out.push("");
  }

  return out.join("\n");
}

function toSerializable(agg) {
  const mapToObj = (m) => Object.fromEntries(m.entries());
  return {
    ...agg,
    delegateStats: { ...agg.delegateStats, byModel: mapToObj(agg.delegateStats.byModel) },
    byModel: mapToObj(agg.byModel),
    byCwd: mapToObj(agg.byCwd),
    cacheMissCauses: mapToObj(agg.cacheMissCauses),
    tools: mapToObj(agg.tools),
    bashCategories: mapToObj(agg.bashCategories),
    bashErrors: mapToObj(agg.bashErrors),
    bashErrorSessions: mapToObj(agg.bashErrorSessions),
    editErrors: mapToObj(agg.editErrors),
    reads: { ...agg.reads, byFile: mapToObj(agg.reads.byFile) },
    systemOverhead: {
      ...agg.systemOverhead,
      turn1ByCwd: mapToObj(agg.systemOverhead.turn1ByCwd),
      registeredTools: mapToObj(agg.systemOverhead.registeredTools),
      advertisedSkills: mapToObj(agg.systemOverhead.advertisedSkills),
      skillsUsed: mapToObj(agg.systemOverhead.skillsUsed),
      projectInstructions: mapToObj(agg.systemOverhead.projectInstructions),
      duplicateInstructions: mapToObj(agg.systemOverhead.duplicateInstructions),
    },
  };
}

function printHelp() {
  console.log(`Usage: node audit-sessions.mjs [options]

Options:
  --since <7d|30d|24h|YYYY-MM-DD>  Include sessions active since time (default: 7d)
  --until <YYYY-MM-DD>             Include sessions active on or before date
  --all                            Analyze all sessions (disables default 7d window)
  --cwd <path-or-substring>        Filter by working directory (repeatable)
  --session <path.jsonl>           Analyze specific session file(s) (repeatable)
  --sessions-dir <dir>             Override sessions root (default: ~/.pi/agent/sessions)
  --exclude <id-or-substring>      Exclude matching session filename/ID (repeatable)
  --include-current                Include active PI_SESSION_FILE / PI_SESSION_ID
  --top <n>                        Max rows in top tables (default: 10)
  --json                           Emit structured JSON instead of Markdown
  -h, --help                       Show this help`);
}

export function runCli(argv = process.argv.slice(2), env = process.env) {
  const opts = parseArgs(argv, env);
  if (opts.help) {
    printHelp();
    return 0;
  }

  const discovered = discoverSessions(opts);
  const analyzed = [];

  for (const item of discovered) {
    const filePath = typeof item === "string" ? item : item.filePath;
    const dirName = typeof item === "string" ? path.basename(path.dirname(item)) : item.dirName;

    let raw;
    try {
      raw = fs.readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    const lines = raw.split("\n");
    const session = analyzeSessionLines(lines, { filePath, dirName });

    // Skip empty / zero-turn sessions
    if (session.assistantTurns === 0 && session.delegateStats.calls === 0) continue;

    // Filter by cwd
    if (!matchesCwdFilter(session.cwd, dirName, opts.cwdFilters)) continue;

    // Filter by exact session timestamps
    if (opts.sinceMs != null && session.lastTs != null && session.lastTs < opts.sinceMs) continue;
    if (opts.untilMs != null && session.firstTs != null && session.firstTs > opts.untilMs) continue;

    analyzed.push(session);
  }

  const agg = aggregateSessions(analyzed, opts.top);
  if (opts.json) {
    console.log(JSON.stringify(toSerializable(agg), null, 2));
  } else {
    console.log(formatMarkdown(agg, opts.top));
  }
  return 0;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
  }
}

if (isMainModule()) {
  try {
    process.exitCode = runCli();
  } catch (err) {
    console.error(`audit-sessions: ${err.message}`);
    process.exitCode = 1;
  }
}
