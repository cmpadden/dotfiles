import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Theme, ThemeBg, ThemeColor } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const HOME_DIR = homedir();

const COMMAND_ALIASES: Readonly<Record<string, string>> = {
  rg: "ripgrep",
};

const SIMPLE_WRAPPERS = new Set([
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
  "npx",
  "pnpx",
  "bunx",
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
  "jj",
  "nix",
  "mise",
  "direnv",
  "helm",
  "terraform",
  "vercel",
  "wrangler",
  "fly",
  "aws",
  "gcloud",
  "az",
  "stripe",
  "turbo",
  "nx",
  "biome",
  "ruff",
]);

/** Flags that consume the following argument before a subcommand. */
const VALUE_FLAGS_BY_TOOL: Readonly<Record<string, ReadonlySet<string>>> = {
  git: new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"]),
  pnpm: new Set(["-F", "--filter", "--filter-prod", "-C", "--dir", "--config", "--workspace-concurrency", "--test-pattern"]),
  npm: new Set(["--prefix", "-w", "--workspace", "--userconfig"]),
  yarn: new Set(["--cwd"]),
  bun: new Set(["--cwd", "--filter", "-c", "--config"]),
  docker: new Set(["-H", "--host", "--context", "--config", "-l", "--log-level"]),
  kubectl: new Set(["-n", "--namespace", "--context", "--kubeconfig", "-s", "--server"]),
  gh: new Set(["-R", "--repo", "--hostname"]),
  wt: new Set(["-C"]),
  cargo: new Set(["--manifest-path", "--target-dir", "-Z"]),
  make: new Set(["-C", "-f", "--file", "--makefile", "-j", "--jobs"]),
  uv: new Set(["--directory", "--project", "--python", "-p", "--config-file"]),
  tmux: new Set(["-L", "-S", "-f"]),
  "pre-commit": new Set(["-c", "--config"]),
};

/** Wrapper subcommands that delegate to a script or binary name immediately after. */
const WRAPPER_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  pnpm: new Set(["run", "exec", "dlx"]),
  npm: new Set(["run", "exec"]),
  yarn: new Set(["run", "exec"]),
  bun: new Set(["run", "x"]),
};

/** First-level resource nouns whose second-level action is part of the command identity. */
const TWO_LEVEL_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  gh: new Set([
    "pr",
    "issue",
    "run",
    "workflow",
    "repo",
    "release",
    "auth",
    "gist",
    "cache",
    "label",
    "secret",
    "variable",
    "codespace",
    "extension",
    "ruleset",
    "ssh-key",
    "gpg-key",
    "config",
    "project",
  ]),
  docker: new Set([
    "compose",
    "container",
    "image",
    "network",
    "volume",
    "buildx",
    "context",
    "system",
    "manifest",
    "plugin",
    "swarm",
    "service",
    "stack",
    "node",
    "secret",
    "config",
  ]),
  git: new Set(["worktree", "stash", "remote", "submodule"]),
  kubectl: new Set(["config", "rollout", "auth", "top"]),
  wt: new Set(["config", "hook", "step"]),
  go: new Set(["mod", "tool"]),
  uv: new Set(["run", "pip", "tool", "python", "cache"]),
  brew: new Set(["services", "tap"]),
};

const SCRIPT_RUNNERS = new Set([
  "node",
  "tsx",
  "ts-node",
  "python",
  "python3",
  "ruby",
  "perl",
  "bash",
  "sh",
  "zsh",
  "vitest",
  "jest",
  "pytest",
  "mocha",
  "ava",
]);

const RUNNER_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  node: new Set([
    "-r",
    "--require",
    "--import",
    "--loader",
    "--conditions",
    "-C",
    "--env-file",
    "--input-type",
    "--test-name-pattern",
    "--test-reporter",
    "--test-reporter-destination",
  ]),
  vitest: new Set(["-c", "--config", "-t", "--testNamePattern", "--reporter", "--dir", "--root"]),
  jest: new Set(["-c", "--config", "-t", "--testNamePattern", "--projects"]),
  pytest: new Set(["-k", "-m", "-c", "-o", "--rootdir", "--maxfail", "--tb"]),
};

const SEARCH_COMMANDS = new Set(["ripgrep", "grep"]);
const SEARCH_VALUE_FLAGS = new Set([
  "-f",
  "--file",
  "-g",
  "--glob",
  "--iglob",
  "-t",
  "--type",
  "-T",
  "--type-not",
  "-A",
  "-B",
  "-C",
  "--context",
  "-m",
  "--max-count",
  "-M",
  "--max-columns",
  "--max-depth",
  "-j",
  "--threads",
  "--color",
  "--encoding",
  "--replace",
  "-r",
  "--sort",
  "--sortr",
  "--engine",
  "--pre",
  "--pre-glob",
]);

const SHELL_SETUP_BUILTINS = new Set([
  "set",
  "export",
  "unset",
  "declare",
  "local",
  "readonly",
  "shopt",
  "trap",
  "umask",
  "alias",
  "unalias",
  "source",
  ".",
]);

/** Shell control/formatting plumbing dropped whenever substantive commands exist. */
const SHELL_PLUMBING_BUILTINS = new Set([
  "true",
  "false",
  ":",
  "echo",
  "printf",
  "[",
  "[[",
  "test",
  "cd",
  "pushd",
  "popd",
  "sleep",
  "wait",
  "exit",
  "return",
  "break",
  "continue",
  "shift",
]);

/** Temp-file / directory scaffolding dropped in multi-command scripts when substantive commands exist. */
const SCAFFOLDING_COMMANDS = new Set([
  "mkdir",
  "rm",
  "rmdir",
  "mktemp",
  "touch",
  "cat",
  "chmod",
  "cp",
  "mv",
  "ln",
  "pwd",
]);

/** Upstream pipe feeders whose sole role is feeding stdin into the next stage. */
const UPSTREAM_PIPE_FEEDERS = new Set(["echo", "printf", "cat", "yes"]);

/** Trailing output-slicing/formatting pipe stages that don't alter command intent. */
const TRAILING_SLICE_PIPES = new Set(["head", "tail", "wc", "cat", "tee", "less", "more"]);

const SKIP_CLOSING_KEYWORDS = new Set(["then", "do", "done", "fi", "else", "esac", "in"]);
const PREFIX_KEYWORDS = new Set(["if", "elif", "while", "until"]);

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SUBCOMMAND_TOKEN_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:@/-]{0,31}$/;
const SIMPLE_SUBCOMMAND_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,23}$/;
const MAX_SUMMARY_ITEMS = 4;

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
    if (!w.quoted && w.value === "command") {
      // `command -v`/`-V` queries command lookup; only unwrap execution forms (`command [-p] [--] cmd`)
      let j = idx + 1;
      let isLookup = false;
      while (j < filtered.length && !filtered[j]!.quoted && filtered[j]!.value.startsWith("-")) {
        const flag = filtered[j]!.value;
        if (flag === "--") {
          j++;
          break;
        }
        if (/^-[a-zA-Z]*[vV][a-zA-Z]*$/.test(flag)) {
          isLookup = true;
          break;
        }
        j++;
      }
      if (!isLookup && j < filtered.length) {
        idx = j;
        continue;
      }
      break;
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

interface ExtractedCommand {
  cmd: string;
  rest: string[];
  isSetup: boolean;
}

function formatSubcommandTool(cmd: string, rest: string[]): string {
  const valueFlags = VALUE_FLAGS_BY_TOOL[cmd];
  const wrappers = WRAPPER_SUBCOMMANDS[cmd];
  const twoLevel = TWO_LEVEL_SUBCOMMANDS[cmd];

  let first: string | undefined;
  let second: string | undefined;

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--") break;
    if (valueFlags?.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith("-")) continue;

    if (!first) {
      if (wrappers?.has(arg)) {
        // Peek ahead for the script/binary being run; if none follows, keep the wrapper itself.
        let foundNext = false;
        for (let j = i + 1; j < rest.length; j++) {
          const next = rest[j]!;
          if (next === "--") break;
          if (next.startsWith("-")) continue;
          if (SUBCOMMAND_TOKEN_RE.test(next) && !next.includes("/")) {
            first = next;
            foundNext = true;
          }
          break;
        }
        if (foundNext) break;
        first = arg;
        break;
      }

      if (SIMPLE_SUBCOMMAND_RE.test(arg)) {
        first = arg;
        if (!twoLevel?.has(arg)) break;
        continue;
      }
      break;
    }

    // Second-level action for resource commands (e.g. `gh pr create`, `docker compose up`)
    if (SIMPLE_SUBCOMMAND_RE.test(arg)) {
      second = arg;
    }
    break;
  }

  if (first && second) return `${cmd} ${first} ${second}`;
  if (first) return `${cmd} ${first}`;
  return cmd;
}

function shortenToken(raw: string, maxLen: number): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1)}…`;
}

function formatScriptRunner(cmd: string, rest: string[]): string {
  const valueFlags = RUNNER_VALUE_FLAGS[cmd];
  let hasNodeTest = false;
  let evalFlag: string | undefined;
  let pyModule: string | undefined;
  let scriptArg: string | undefined;

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--") break;
    if (cmd === "node" && arg === "--test") {
      hasNodeTest = true;
      continue;
    }
    if (
      (cmd === "node" && (arg === "-e" || arg === "--eval" || arg === "-p" || arg === "--print")) ||
      ((cmd === "tsx" || cmd === "ts-node" || cmd === "ruby" || cmd === "perl") && arg === "-e") ||
      ((cmd === "python" || cmd === "python3" || cmd === "bash" || cmd === "sh" || cmd === "zsh") && arg === "-c")
    ) {
      evalFlag = arg.startsWith("--") ? (cmd === "node" ? "-e" : arg) : arg;
      break;
    }
    if ((cmd === "python" || cmd === "python3") && arg === "-m" && i + 1 < rest.length) {
      pyModule = rest[i + 1]!;
      break;
    }
    if (valueFlags?.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    // Skip `vitest run <file>` wrapper word when a file follows
    if (cmd === "vitest" && arg === "run") {
      continue;
    }
    scriptArg = arg;
    break;
  }

  if (pyModule) return `${cmd} -m ${shortenToken(pyModule, 20)}`;
  if (evalFlag) return `${cmd} ${evalFlag}`;

  if (scriptArg) {
    const cleaned = scriptArg.includes("/") ? basename(scriptArg) : scriptArg;
    if (cleaned && !cleaned.includes("\n") && !cleaned.startsWith("$")) {
      const short = shortenToken(cleaned, 48);
      return hasNodeTest ? `${cmd} --test ${short}` : `${cmd} ${short}`;
    }
  }
  if (hasNodeTest) return `${cmd} --test`;
  return cmd;
}

function formatSearchCommand(cmd: string, rest: string[]): string {
  let pattern: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--") {
      if (i + 1 < rest.length) pattern = rest[i + 1]!;
      break;
    }
    if (arg === "-e" || arg === "--regexp") {
      if (i + 1 < rest.length) {
        pattern = rest[i + 1]!;
        break;
      }
      continue;
    }
    if (SEARCH_VALUE_FLAGS.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    pattern = arg;
    break;
  }

  if (!pattern) return cmd;
  const compact = pattern.replace(/\s+/g, " ").trim();
  if (!compact) return cmd;
  return `${cmd} /${shortenToken(compact, 20)}/`;
}

function formatCommandSegment(entry: ExtractedCommand): string {
  if (SUBCOMMAND_TOOLS.has(entry.cmd)) {
    return formatSubcommandTool(entry.cmd, entry.rest);
  }
  if (SCRIPT_RUNNERS.has(entry.cmd)) {
    return formatScriptRunner(entry.cmd, entry.rest);
  }
  if (SEARCH_COMMANDS.has(entry.cmd)) {
    return formatSearchCommand(entry.cmd, entry.rest);
  }
  return entry.cmd;
}

function extractGitCDir(entry: ExtractedCommand): string | undefined {
  if (entry.cmd !== "git") return undefined;
  for (let i = 0; i < entry.rest.length; i++) {
    const arg = entry.rest[i]!;
    if (arg === "--") break;
    if (arg === "-C" && i + 1 < entry.rest.length) {
      return entry.rest[i + 1]!;
    }
    if (arg === "-c" || arg === "--git-dir" || arg === "--work-tree") {
      i++;
      continue;
    }
    if (!arg.startsWith("-")) break;
  }
  return undefined;
}

function formatDirContext(rawDir: string | undefined, cwd: string | undefined): string {
  if (!rawDir) return "";
  const trimmed = rawDir.trim();
  if (!trimmed || trimmed === "-" || trimmed.startsWith("$")) return "";

  const expanded = trimmed === "~"
    ? HOME_DIR
    : trimmed.startsWith("~/")
      ? resolve(HOME_DIR, trimmed.slice(2))
      : trimmed;

  if (cwd) {
    const abs = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
    if (abs === resolve(cwd)) return "";
    const rel = toPosix(relative(cwd, abs));
    if (rel && rel !== "." && !rel.startsWith("..") && !isAbsolute(rel)) {
      const label = rel.length <= 24 ? rel : basename(abs);
      return label ? `${label}/` : "";
    }
    const shortened = toPosix(shortenHome(abs));
    const label = shortened.length <= 24 ? shortened : basename(abs);
    return label ? `${label}/` : "";
  }

  const shortened = toPosix(shortenHome(expanded)).replace(/\/+$/, "");
  if (!shortened || shortened === ".") return "";
  const label = shortened.length <= 24 ? shortened : basename(shortened);
  return label ? `${label}/` : "";
}

function cleanPipeline(stages: ExtractedCommand[]): ExtractedCommand[] {
  let cleaned = stages.slice();
  // Strip upstream pipe feeders (`printf ... | pi`, `cat file | grep ...`) when piped into real stages
  while (cleaned.length > 1 && UPSTREAM_PIPE_FEEDERS.has(cleaned[0]!.cmd)) {
    cleaned.shift();
  }
  // Strip trailing output-slicing pipes (`... | head`, `... | tail`, `... | wc`)
  while (cleaned.length > 1 && TRAILING_SLICE_PIPES.has(cleaned[cleaned.length - 1]!.cmd)) {
    cleaned.pop();
  }
  return cleaned;
}

function pipelineTier(stages: ExtractedCommand[]): 1 | 2 | 3 {
  if (stages.every((s) => SHELL_PLUMBING_BUILTINS.has(s.cmd))) return 1;
  if (stages.every((s) => SHELL_PLUMBING_BUILTINS.has(s.cmd) || SCAFFOLDING_COMMANDS.has(s.cmd))) return 2;
  return 3;
}

interface SummaryItem {
  label: string;
  isPipe: boolean;
}

function formatSummaryItems(rawLabels: Array<{ label: string; isPipe: boolean }>): string {
  // 1. Deduplicate identical labels while preserving first-seen order
  const deduped: SummaryItem[] = [];
  const seen = new Set<string>();
  for (const entry of rawLabels) {
    if (seen.has(entry.label)) continue;
    seen.add(entry.label);
    deduped.push({ label: entry.label, isPipe: entry.isPipe });
  }

  // 2. Merge consecutive subcommands sharing the same subcommand tool
  //    e.g. `git add`, `git commit`, `git push` -> `git add, commit, push`
  const merged: string[] = [];
  let i = 0;
  while (i < deduped.length) {
    const cur = deduped[i]!;
    const curParts = !cur.isPipe ? cur.label.split(" ") : null;
    if (curParts && curParts.length === 2 && SUBCOMMAND_TOOLS.has(curParts[0]!)) {
      const tool = curParts[0]!;
      const subs = [curParts[1]!];
      let j = i + 1;
      while (j < deduped.length) {
        const next = deduped[j]!;
        const nextParts = !next.isPipe ? next.label.split(" ") : null;
        if (nextParts && nextParts.length === 2 && nextParts[0] === tool) {
          subs.push(nextParts[1]!);
          j++;
        } else {
          break;
        }
      }
      if (subs.length > 1) {
        if (subs.length > MAX_SUMMARY_ITEMS) {
          merged.push(`${tool} ${subs.slice(0, MAX_SUMMARY_ITEMS).join(", ")} (+${subs.length - MAX_SUMMARY_ITEMS})`);
        } else {
          merged.push(`${tool} ${subs.join(", ")}`);
        }
        i = j;
        continue;
      }
    }

    merged.push(cur.label);
    i++;
  }

  if (merged.length > MAX_SUMMARY_ITEMS) {
    return `${merged.slice(0, MAX_SUMMARY_ITEMS).join("; ")} (+${merged.length - MAX_SUMMARY_ITEMS})`;
  }
  return merged.join("; ");
}

export interface BashAnalysis {
  summary: string;
  context: string;
}

/**
 * Analyze a shell command into a high-signal summary + optional directory context:
 * - Leading `cd <dir>` (when it's the sole directory change) moves into `context`
 * - Shell plumbing (`echo`, `true`, `[`, `cd`, trailing `| head`/`| tail`) and temp scaffolding
 *   (`rm`, `mkdir`, `cat`) are dropped when substantive commands are present
 * - Per-segment subcommands, script targets, and search patterns are preserved
 * - Repeated commands are deduplicated (`opencode ×2`) and consecutive same-tool subcommands merged
 */
export function analyzeBashCommand(command: string | undefined, cwd?: string): BashAnalysis {
  if (typeof command !== "string" || command.trim() === "") {
    return { summary: "...", context: "" };
  }

  const segments = parseShellSegments(command);
  const rawPipelines: ExtractedCommand[][] = [];

  for (const segment of segments) {
    const item = extractCommand(segment.words);
    if (!item) continue;
    if (segment.separatorBefore === "|" && rawPipelines.length > 0) {
      rawPipelines[rawPipelines.length - 1]!.push(item);
    } else {
      rawPipelines.push([item]);
    }
  }

  // Drop shell-setup builtins (`set -e`, `export FOO=1`, ...) when real commands follow
  const nonSetup = rawPipelines.filter((p) => !(p.length === 1 && p[0]!.isSetup));
  const pipelines = nonSetup.length > 0 ? nonSetup : rawPipelines;

  if (pipelines.length === 0) {
    const singleLine = command.trim().replace(/\s+/g, " ");
    return { summary: singleLine || "...", context: "" };
  }

  // Extract a single leading `cd <dir>` into `context` when no other `cd` appears later
  let context = "";
  let working = pipelines;
  const cdIndices: number[] = [];
  for (let i = 0; i < working.length; i++) {
    const p = working[i]!;
    if (p.length === 1 && p[0]!.cmd === "cd") {
      cdIndices.push(i);
    }
  }
  if (cdIndices.length === 1 && cdIndices[0] === 0 && working.length > 1) {
    const cdTarget = working[0]![0]!.rest.find((a) => !a.startsWith("-"));
    context = formatDirContext(cdTarget, cwd);
    working = working.slice(1);
  }

  // Clean pipe feeders / trailing slicers within each pipeline
  const cleaned = working.map(cleanPipeline).filter((p) => p.length > 0);

  // Keep highest-signal tier present (3 = substantive, 2 = fs scaffolding, 1 = shell plumbing)
  const tiers = cleaned.map(pipelineTier);
  const maxTier = Math.max(...tiers) as 1 | 2 | 3;
  const selected = cleaned.filter((_, idx) => tiers[idx] === maxTier);

  // If no `cd` context was found, check if all selected commands share a single `git -C <dir>`
  if (!context && selected.length > 0) {
    const gitDirs = new Set<string>();
    let allHaveGitC = true;
    for (const pipe of selected) {
      const dir = extractGitCDir(pipe[0]!);
      if (!dir) {
        allHaveGitC = false;
        break;
      }
      gitDirs.add(dir);
    }
    if (allHaveGitC && gitDirs.size === 1) {
      context = formatDirContext([...gitDirs][0], cwd);
    }
  }

  const formatted = selected.map((pipe) => ({
    label: pipe.map(formatCommandSegment).join(" | "),
    isPipe: pipe.length > 1,
  }));

  return {
    summary: formatSummaryItems(formatted),
    context,
  };
}

/** Condense a shell command into a high-signal single-line summary. */
export function summarizeBashCommand(command: string | undefined): string {
  return analyzeBashCommand(command).summary;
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
    const { summary, context } = analyzeBashCommand(cmd, cwd);
    return {
      displayName,
      summary,
      context,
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

const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;
const EXIT_CODE_LINE_RE = /^(?:Command )?(?:exited|failed)(?: with)?(?: exit)? code (\d+)\.?$/i;
const ERROR_SIGNAL_RE =
  /\b(?:error|err|fail(?:ed|ure)?|exception|enoent|eacces|eexist|not found|denied|cannot|invalid|unexpected|assert(?:ion)?|fatal|panic|command not found|syntaxerror|typeerror|referenceerror)\b|[✗✖]/i;
const LEADING_STATUS_SYMBOL_RE = /^[✖✗✘×❌]+\s*/;
const STACK_FRAME_RE = /^\s*at\s+/;
const DECORATIVE_LINE_RE = /^[\s─━═\-_*=.`~]+$/;

/** Extract a concise single-line failure summary from a failed tool result. */
export function extractErrorPreview(result: AgentToolResult<unknown> | undefined): string {
  const raw = textFromResult(result);
  if (!raw) return "";

  const lines = raw
    .replace(ANSI_RE, "")
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l.length > 0);

  if (lines.length === 0) return "";

  let exitCode: string | undefined;
  let bodyLines = lines;
  const lastMatch = EXIT_CODE_LINE_RE.exec(lines[lines.length - 1]!);
  if (lastMatch) {
    exitCode = lastMatch[1];
    bodyLines = lines.slice(0, -1);
  }

  const meaningful = bodyLines.filter((l) => !STACK_FRAME_RE.test(l) && !DECORATIVE_LINE_RE.test(l));
  const pool = meaningful.length > 0 ? meaningful : bodyLines;

  let detail = "";
  if (pool.length > 0) {
    const scanStart = Math.max(0, pool.length - 20);
    for (let i = pool.length - 1; i >= scanStart; i--) {
      if (ERROR_SIGNAL_RE.test(pool[i]!)) {
        detail = pool[i]!;
        break;
      }
    }
    if (!detail) {
      detail = !exitCode && pool.length <= 3 ? pool[0]! : pool[pool.length - 1]!;
    }
    detail = detail.replace(LEADING_STATUS_SYMBOL_RE, "").trim();
  }

  if (exitCode && detail) return `exit ${exitCode}: ${detail}`;
  if (exitCode) return `exit ${exitCode}`;
  return detail;
}

/** Self-explanatory compact duration (`0.2s`, `1.4s`, `12s`, `1m05s`), omitting < 0.1s completed calls. */
export function formatDuration(ms: number | undefined, isPartial = false): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
  if (isPartial) {
    const totalSeconds = Math.floor(ms / 1000);
    if (totalSeconds < 60) return `${totalSeconds}s`;
    const minutes = Math.floor(totalSeconds / 60);
    return `${minutes}m${String(totalSeconds % 60).padStart(2, "0")}s`;
  }
  if (ms < 100) return "";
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
  rowWidth: number;
  padLeft: number;
  padRight: number;
  nameWidth: number;
  contextWidth: number;
  addedWidth: number;
  removedWidth: number;
  diffWidth: number;
  statusWidth: number;
  durationWidth: number;
  rightGap: number;
  rightBlockWidth: number;
  summaryEndCol: number;
}

export interface GroupLayoutExtra {
  status?: ToolRowStatus;
  durationText?: string;
  diffStats?: DiffStats;
}

export function summarizeRunMeta(rows: readonly FormattedRowInput[]): {
  status: ToolRowStatus;
  diffStats?: DiffStats;
} {
  const anyRunning = rows.some((r) => r.status === "running");
  const lastRow = rows[rows.length - 1];
  const status: ToolRowStatus =
    anyRunning ? "running" : lastRow?.status === "failed" ? "failed" : "done";
  let added = 0;
  let removed = 0;
  for (const r of rows) {
    if (r.diffStats) {
      added += r.diffStats.added;
      removed += r.diffStats.removed;
    }
  }
  return {
    status,
    diffStats: added > 0 || removed > 0 ? { added, removed } : undefined,
  };
}

function styleToolStatus(status: ToolRowStatus, text: string, theme: Theme): string {
  return status === "failed"
    ? theme.fg("error", text)
    : status === "running"
      ? theme.fg("warning", text)
      : theme.fg("muted", text);
}

export function computeGroupLayout(
  rows: readonly FormattedRowInput[],
  width: number,
  outputPad: number,
  indent = 0,
  extra?: GroupLayoutExtra,
): GroupLayout {
  const rowWidth = Math.max(1, width);
  const padRight = Math.max(1, outputPad);
  const padLeft = padRight + Math.max(0, indent);
  const maxName = rows.reduce((max, r) => Math.max(max, Math.min(10, visibleWidth(r.displayName))), 4);
  const nameWidth = Math.max(4, Math.min(10, maxName));

  const statusWidth = Math.max(
    rows.reduce((max, r) => Math.max(max, r.status.length), 4),
    extra?.status ? extra.status.length : 0,
  );
  const maxDur = Math.max(
    rows.reduce((max, r) => Math.max(max, visibleWidth(r.durationText)), 0),
    extra?.durationText ? visibleWidth(extra.durationText) : 0,
  );
  const durationWidth = Math.min(7, maxDur);
  const rightGap = durationWidth > 0 ? 2 : 0;
  const rightBlockWidth = durationWidth + rightGap + statusWidth;

  const prefixWidth = padLeft + nameWidth + 2; // padLeft + name + gutter(2)
  const rightTotalWidth = rightBlockWidth + padRight;
  const middleBudget = Math.max(0, rowWidth - prefixWidth - 2 - rightTotalWidth);
  let remaining = middleBudget;

  let addedWidth = extra?.diffStats ? `+${extra.diffStats.added}`.length : 0;
  let removedWidth = extra?.diffStats ? `-${extra.diffStats.removed}`.length : 0;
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

  const metaWidth =
    (contextWidth > 0 ? contextWidth : 0) +
    (diffWidth > 0 ? (contextWidth > 0 ? 2 : 0) + diffWidth : 0);
  const summaryBudget =
    metaWidth > 0 && middleBudget > metaWidth + 6 ? middleBudget - metaWidth - 2 : middleBudget;
  const summaryEndCol = prefixWidth + summaryBudget;

  return {
    rowWidth,
    padLeft,
    padRight,
    nameWidth,
    contextWidth,
    addedWidth,
    removedWidth,
    diffWidth,
    statusWidth,
    durationWidth,
    rightGap,
    rightBlockWidth,
    summaryEndCol,
  };
}

export function renderToolRowLine(
  row: FormattedRowInput,
  layout: GroupLayout,
  width: number,
  theme: Theme,
): string {
  const renderWidth = Math.min(width, layout.rowWidth);
  const leftPad = " ".repeat(layout.padLeft);
  const rightPad = " ".repeat(layout.padRight);

  // Col 1: tool name (left-aligned within nameWidth)
  const truncatedName = truncateToWidth(theme.fg(toolNameColor(row.toolName), row.displayName), layout.nameWidth, theme.fg("muted", "…"));
  const namePad = " ".repeat(Math.max(0, layout.nameWidth - visibleWidth(truncatedName)));
  const styledName = truncatedName + namePad;

  // Right block: right-aligned duration + gap + status
  const statusPadded = row.status.padEnd(layout.statusWidth, " ");
  const styledStatus = styleToolStatus(row.status, statusPadded, theme);

  const durTrunc = layout.durationWidth > 0
    ? truncateToWidth(theme.fg("muted", row.durationText), layout.durationWidth, "")
    : "";
  const durPadded = layout.durationWidth > 0
    ? " ".repeat(Math.max(0, layout.durationWidth - visibleWidth(durTrunc))) + durTrunc
    : "";

  const rightBlock = layout.durationWidth > 0
    ? durPadded + " ".repeat(layout.rightGap) + styledStatus
    : styledStatus;

  const leftPrefix = leftPad + styledName + "  ";
  const leftPrefixWidth = layout.padLeft + layout.nameWidth + 2;
  const rightTotalWidth = layout.rightBlockWidth + layout.padRight;

  const middleBudget = Math.max(0, renderWidth - leftPrefixWidth - 2 - rightTotalWidth);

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

  const line = `${leftPrefix}${middle}  ${rightBlock}${rightPad}`;
  return truncateToWidth(line, renderWidth, "");
}

export function renderErrorPreviewLine(
  preview: string,
  layout: GroupLayout,
  width: number,
  theme: Theme,
): string {
  const renderWidth = Math.min(width, layout.rowWidth);
  const maxEndCol = Math.min(layout.summaryEndCol, Math.max(0, renderWidth - layout.rightBlockWidth - layout.padRight - 2));
  const pad = " ".repeat(layout.padLeft);
  const prefix = `${pad}${theme.fg("borderMuted", "└")} `;
  const budget = Math.max(0, maxEndCol - visibleWidth(prefix));
  const msg = truncateToWidth(theme.fg("error", preview), budget, theme.fg("muted", "…"));
  return truncateToWidth(`${prefix}${msg}`, maxEndCol, "");
}

export interface RunSummaryInput {
  rows: readonly FormattedRowInput[];
  expanded: boolean;
  active: boolean;
  durationText: string;
}

function sgrResetsBg(params: string): boolean {
  if (params === "") return true;
  const parts = params.split(";").map((p) => (p === "" ? 0 : Number(p)));
  let resets = false;
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i]!;
    if (code === 0 || code === 49) {
      resets = true;
    } else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
      resets = false;
    } else if (code === 48) {
      resets = false;
      const mode = parts[i + 1];
      if (mode === 5) i += 2;
      else if (mode === 2) i += 4;
    } else if (code === 38) {
      const mode = parts[i + 1];
      if (mode === 5) i += 2;
      else if (mode === 2) i += 4;
    }
  }
  return resets;
}

export function fillBgLine(content: string, width: number, bg: ThemeBg, theme: Theme): string {
  const renderWidth = Math.max(1, width);
  const truncated = truncateToWidth(content, renderWidth, "");
  const padRight = " ".repeat(Math.max(0, renderWidth - visibleWidth(truncated)));
  const bgAnsi = typeof theme.getBgAnsi === "function" ? theme.getBgAnsi(bg) : "";
  const reapplied = bgAnsi
    ? truncated.replace(/\x1b\[([0-9;]*)m/g, (match, params: string) =>
        sgrResetsBg(params) ? `${match}${bgAnsi}` : match,
      )
    : truncated;
  return theme.bg(bg, reapplied + padRight);
}

/**
 * Render a full-width, subtly filled single-line summary for a multi-tool run (Level 0)
 * or its collapsible header when expanded into the full command chain (Level 1).
 */
export function renderRunSummaryLine(
  input: RunSummaryInput,
  width: number,
  outputPad: number,
  theme: Theme,
  layout?: GroupLayout,
): string {
  const { rows, expanded, active, durationText } = input;
  const renderWidth = Math.max(1, width);
  const padLeft = Math.max(1, outputPad);
  const pad = " ".repeat(padLeft);

  const caret = theme.fg("muted", expanded ? "▾" : "▸");

  const runningRows = rows.filter((r) => r.status === "running");
  const failedCount = rows.filter((r) => r.status === "failed").length;
  const lastRow = rows[rows.length - 1];

  const runStatus: ToolRowStatus =
    runningRows.length > 0 ? "running" : lastRow?.status === "failed" ? "failed" : "done";

  const rightParts: string[] = [];

  // Rolling live view while collapsed and run is still active
  if (!expanded && active && lastRow) {
    const spotlight = runningRows[runningRows.length - 1] ?? lastRow;
    if (durationText) rightParts.push(theme.fg("muted", truncateToWidth(durationText, 7, "")));
    rightParts.push(styleToolStatus(runStatus, runStatus, theme));

    const rightBlock = rightParts.join("  ");
    const rightWidth = visibleWidth(rightBlock);

    const prefix = `${pad}${caret} ${theme.fg("text", String(rows.length))} `;
    const prefixWidth = visibleWidth(prefix);
    const middleBudget = Math.max(0, renderWidth - prefixWidth - (rightWidth > 0 ? rightWidth + 2 : 0) - padLeft);

    let ctxCol = "";
    let ctxWidth = 0;
    if (spotlight.context && middleBudget >= 32) {
      ctxWidth = Math.min(24, visibleWidth(spotlight.context), Math.floor(middleBudget * 0.32));
      ctxCol = truncateToWidth(theme.fg("muted", spotlight.context), ctxWidth, theme.fg("muted", "…"));
      ctxWidth = visibleWidth(ctxCol);
    }

    const extraRunning =
      runningRows.length > 1 ? ` ${theme.fg("muted", `(+${runningRows.length - 1} running)`)}` : "";
    const failBadge =
      failedCount > 0 ? ` ${theme.fg("error", `· ${failedCount} failed`)}` : "";
    const styledTool = theme.fg(toolNameColor(spotlight.toolName), spotlight.displayName);
    const bodyRaw = `${styledTool} ${theme.fg("text", spotlight.summary)}${extraRunning}${failBadge}`;

    let middle = "";
    if (ctxWidth > 0 && middleBudget > ctxWidth + 8) {
      const bodyBudget = middleBudget - ctxWidth - 2;
      const bodyText = truncateToWidth(bodyRaw, bodyBudget, theme.fg("muted", "…"));
      const bodyPad = " ".repeat(Math.max(0, bodyBudget - visibleWidth(bodyText)));
      middle = `${bodyText}${bodyPad}  ${ctxCol}`;
    } else {
      const bodyText = truncateToWidth(bodyRaw, middleBudget, theme.fg("muted", "…"));
      const bodyPad = " ".repeat(Math.max(0, middleBudget - visibleWidth(bodyText)));
      middle = `${bodyText}${bodyPad}`;
    }

    const line = rightWidth > 0 ? `${prefix}${middle}  ${rightBlock}${pad}` : `${prefix}${middle}${pad}`;
    return fillBgLine(line, renderWidth, "toolPendingBg", theme);
  }

  // Folded completed summary OR expanded chain header
  const counts = new Map<string, number>();
  let totalAdded = 0;
  let totalRemoved = 0;
  for (const r of rows) {
    counts.set(r.displayName, (counts.get(r.displayName) ?? 0) + 1);
    if (r.diffStats) {
      totalAdded += r.diffStats.added;
      totalRemoved += r.diffStats.removed;
    }
  }
  const entries = [...counts.entries()];
  const shown = entries.slice(0, MAX_SUMMARY_ITEMS).map(([name, n]) => `${n} ${name}`);
  if (entries.length > MAX_SUMMARY_ITEMS) {
    shown.push(`(+${entries.length - MAX_SUMMARY_ITEMS})`);
  }
  const breakdown = shown.join(", ");

  if (layout) {
    if (layout.diffWidth > 0 && (totalAdded > 0 || totalRemoved > 0)) {
      const addStr = `+${totalAdded}`.padStart(layout.addedWidth, " ");
      const remStr = `-${totalRemoved}`.padStart(layout.removedWidth, " ");
      rightParts.push(`${theme.fg("toolDiffAdded", addStr)} ${theme.fg("toolDiffRemoved", remStr)}`);
    }
    if (layout.durationWidth > 0) {
      const durTrunc = truncateToWidth(theme.fg("muted", durationText), layout.durationWidth, "");
      const durPadded = " ".repeat(Math.max(0, layout.durationWidth - visibleWidth(durTrunc))) + durTrunc;
      rightParts.push(durPadded);
    }
    rightParts.push(styleToolStatus(runStatus, runStatus.padEnd(layout.statusWidth, " "), theme));
  } else {
    if (totalAdded > 0 || totalRemoved > 0) {
      rightParts.push(`${theme.fg("toolDiffAdded", `+${totalAdded}`)} ${theme.fg("toolDiffRemoved", `-${totalRemoved}`)}`);
    }
    if (durationText) {
      rightParts.push(theme.fg("muted", truncateToWidth(durationText, 7, "")));
    }
    rightParts.push(styleToolStatus(runStatus, runStatus, theme));
  }

  const rightBlock = rightParts.join("  ");
  const rightWidth = visibleWidth(rightBlock);

  const prefix = `${pad}${caret} ${theme.fg("text", `${rows.length} steps`)}  `;
  const prefixWidth = visibleWidth(prefix);
  const middleBudget = Math.max(0, renderWidth - prefixWidth - (rightWidth > 0 ? rightWidth + 2 : 0) - padLeft);

  const failBadge = failedCount > 0 ? ` ${theme.fg("error", `· ${failedCount} failed`)}` : "";
  const bodyRaw = `${theme.fg("text", breakdown)}${failBadge}`;
  const bodyText = truncateToWidth(bodyRaw, middleBudget, theme.fg("muted", "…"));
  const bodyPad = " ".repeat(Math.max(0, middleBudget - visibleWidth(bodyText)));

  const line = rightWidth > 0 ? `${prefix}${bodyText}${bodyPad}  ${rightBlock}${pad}` : `${prefix}${bodyText}${bodyPad}${pad}`;
  return fillBgLine(line, renderWidth, "toolPendingBg", theme);
}

export { textFromResult };
