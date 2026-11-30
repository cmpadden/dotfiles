import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import { type ToolRenderContext, ToolRunTracker } from "../extensions/minimal.ts";
import {
  analyzeBashCommand,
  extractErrorPreview,
  formatDuration,
  MAX_ROW_WIDTH,
  splitPathDisplay,
  summarizeBashCommand,
  summarizeTool,
} from "../extensions/tool-summary.ts";

const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");

const mockTheme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;

function makeContext(overrides: Partial<ToolRenderContext> = {}): ToolRenderContext {
  return {
    args: {},
    toolCallId: "tc-1",
    invalidate: () => {},
    lastComponent: undefined,
    state: {},
    cwd: "/repo/argo-cd",
    executionStarted: true,
    argsComplete: true,
    isPartial: false,
    expanded: false,
    showImages: true,
    isError: false,
    durationMs: 250,
    outputPad: 0,
    keyText: () => "ctrl+o",
    keyHint: (_id, desc) => desc,
    ...overrides,
  };
}

describe("summarizeBashCommand & analyzeBashCommand", () => {
  it("extracts per-segment subcommands, strips trailing slicers, and merges consecutive same-tool subcommands", () => {
    const cmd =
      'git log --oneline -n 5; git status -s | head -n 20; ls -la; rg "auth|sso" docs/ | head -n 10; ls src | grep foo; ls docs | grep bar';
    assert.equal(
      summarizeBashCommand(cmd),
      "git log, status; ls; ripgrep /auth|sso/; ls | grep /foo/ (+1)",
    );
  });

  it("unwraps rtk, rtk proxy, env, sudo, timeout, and env assignments", () => {
    assert.equal(
      summarizeBashCommand("FOO=1 rtk git status -s && rtk proxy rg -n auth src/ | head -n 5"),
      "git status; ripgrep /auth/",
    );
    assert.equal(
      summarizeBashCommand("env -u DEBUG BAR=2 timeout 10s sudo -n make test"),
      "make test",
    );
  });

  it("keeps subcommands across compound commands, flags, wrappers, and two-level CLIs", () => {
    assert.equal(summarizeBashCommand("git -C /tmp status --short"), "git status");
    assert.equal(summarizeBashCommand("make lint"), "make lint");
    assert.equal(summarizeBashCommand("rg -n foo src/"), "ripgrep /foo/");
    assert.equal(
      summarizeBashCommand("pnpm --filter @app/web run typecheck && pnpm -F @app/api lint && pnpm test"),
      "pnpm typecheck, lint, test",
    );
    assert.equal(
      summarizeBashCommand("git add -A && git commit -m 'msg' && git push && cat <<'EOF' > /tmp/pr.md\nbody\nEOF\ngh pr create --body-file /tmp/pr.md && rm -f /tmp/pr.md"),
      "git add, commit, push; gh pr create",
    );
    assert.equal(
      summarizeBashCommand("docker compose up -d && wt list | grep feat | head -n 5"),
      "docker compose up; wt list | grep /feat/",
    );
  });

  it("extracts leading cd and git -C into directory context", () => {
    const wt = analyzeBashCommand("cd /repo/worktree-feat && pnpm --filter web test", "/repo/main");
    assert.equal(wt.summary, "pnpm test");
    assert.equal(wt.context, "/repo/worktree-feat/");

    const sub = analyzeBashCommand("cd packages/web && git status && git diff", "/repo/main");
    assert.equal(sub.summary, "git status, diff");
    assert.equal(sub.context, "packages/web/");

    const gitC = analyzeBashCommand("git -C /tmp status --short", "/repo/main");
    assert.equal(gitC.summary, "git status");
    assert.equal(gitC.context, "/tmp/");

    // Multiple cd targets in one script should not be misattributed to the first dir
    const multiCd = analyzeBashCommand("cd /tmp/a && opencode; cd /tmp/b && pi", "/repo/main");
    assert.equal(multiCd.summary, "opencode; pi");
    assert.equal(multiCd.context, "");
  });

  it("drops shell plumbing and temp scaffolding in multi-step scripts and deduplicates repeats", () => {
    const harness = [
      "rm -rf /tmp/a && mkdir -p /tmp/a",
      "printf 'hi' > /tmp/a/in",
      "echo '=== run 1 ==='",
      "cd /tmp/a && rm -f out && cat /tmp/a/in > out && opencode --print",
      "echo done && node -e 'console.log(1)'",
      "[ -f out ] && opencode --print || true",
      "node -e 'console.log(2)' | tail -n 5",
      "cd /tmp/b && rm -rf x && mkdir -p x && fx run && node -e 'console.log(3)'",
    ].join("\n");
    assert.equal(summarizeBashCommand(harness), "opencode; node -e; fx");

    const pipedFeeders =
      "echo start; cd /tmp/a; printf 'hi' | opencode; echo mid; cd /tmp/b; printf 'hi' | pi; echo end; cd /tmp/c; printf 'hi' | fx; node check.mjs; rm -rf /tmp/x";
    assert.equal(summarizeBashCommand(pipedFeeders), "opencode; pi; fx; node check.mjs");

    // `command -v` is a lookup builtin, not an execution wrapper
    assert.equal(summarizeBashCommand("command -v tsc || ls a || ls b"), "command; ls");
    assert.equal(summarizeBashCommand("command -p git status"), "git status");

    // Standalone scaffolding is preserved when no substantive commands exist
    assert.equal(summarizeBashCommand("rm -rf dist && mkdir -p dist"), "rm; mkdir");
  });

  it("summarizes script and test runners meaningfully", () => {
    assert.equal(summarizeBashCommand("node --test scripts/resolve-benchmark-request.test.mjs"), "node --test resolve-benchmark-request.test.mjs");
    assert.equal(summarizeBashCommand("node -e 'console.log(1)'"), "node -e");
    assert.equal(summarizeBashCommand("python3 -m pytest tests/test_auth.py"), "python3 -m pytest");
    assert.equal(summarizeBashCommand("bash scripts/deploy.sh --prod"), "bash deploy.sh");
  });

  it("ignores pipes/semicolons inside quotes and skips heredoc bodies", () => {
    assert.equal(
      summarizeBashCommand('rg "a | b; c" file.txt | tail -n 5'),
      "ripgrep /a | b; c/",
    );
    const heredoc = "cat <<'EOF' | grep foo\nnot_a_cmd | fake; bogus\nEOF\ngit status";
    assert.equal(summarizeBashCommand(heredoc), "grep /foo/; git status");
  });

  it("ignores quoted-value variable assignments, shell setup builtins, and temp scaffolding", () => {
    const script = [
      "set -e",
      'TSC="/repo/node_modules/.bin/tsc"',
      'PI_NM="/repo/node_modules"',
      'NODE_TYPES="/repo/node_modules/@types"',
      "cat > /tmp/tsconfig.json <<EOF",
      "{}",
      "EOF",
      '"$TSC" -p /tmp/tsconfig.json',
      "rm -f /tmp/tsconfig.json",
    ].join("\n");
    assert.equal(summarizeBashCommand(script), "$TSC");
  });

  it("handles empty or partial commands", () => {
    assert.equal(summarizeBashCommand(""), "...");
    assert.equal(summarizeBashCommand(undefined), "...");
  });
});

describe("extractErrorPreview", () => {
  it("extracts exit code and high-signal error line while ignoring stack frames and ANSI", () => {
    const result = {
      content: [
        {
          type: "text" as const,
          text: [
            "Running suite...",
            "\x1b[31mAssertionError: expected 2 to equal 3\x1b[0m",
            "    at Object.<anonymous> (/repo/test.mjs:12:5)",
            "    at Module._compile (node:internal/modules/cjs/loader:1234:14)",
            "Command exited with code 1",
          ].join("\n"),
        },
      ],
      details: {},
    };
    assert.equal(extractErrorPreview(result), "exit 1: AssertionError: expected 2 to equal 3");
  });

  it("strips leading cross symbols from failure lines", () => {
    const result = {
      content: [
        {
          type: "text" as const,
          text: "  ✖ summarizes script and test runners meaningfully (0.349792ms)\nCommand exited with code 1",
        },
      ],
      details: {},
    };
    assert.equal(
      extractErrorPreview(result),
      "exit 1: summarizes script and test runners meaningfully (0.349792ms)",
    );
  });

  it("handles bare exit code and concise tool errors", () => {
    assert.equal(
      extractErrorPreview({ content: [{ type: "text", text: "Command exited with code 127" }], details: {} }),
      "exit 127",
    );
    assert.equal(
      extractErrorPreview({ content: [{ type: "text", text: "File not found: src/missing.ts" }], details: {} }),
      "File not found: src/missing.ts",
    );
    assert.equal(extractErrorPreview(undefined), "");
  });
});

describe("splitPathDisplay & summarizeTool", () => {
  it("splits read paths into filename and directory context", () => {
    assert.deepEqual(splitPathDisplay("CHANGELOG.md", "/repo/argo-cd"), {
      name: "CHANGELOG.md",
      dir: "argo-cd/",
    });
    assert.deepEqual(splitPathDisplay("docs/user-management/index.md", "/repo/argo-cd"), {
      name: "index.md",
      dir: "docs/user-management/",
    });
    const deep = splitPathDisplay("a/very/deep/nested/directory/user-management/index.md", "/repo/argo-cd");
    assert.deepEqual(deep, {
      name: "index.md",
      dir: "user-management/",
    });
  });

  it("summarizes read with range and edit with diff stats", () => {
    const read = summarizeTool(
      "read",
      { path: "CHANGELOG.md", offset: 1, limit: 50 },
      undefined,
      "/repo/argo-cd",
    );
    assert.equal(read.summary, "CHANGELOG.md:1-50");
    assert.equal(read.context, "argo-cd/");

    const edit = summarizeTool(
      "edit",
      { path: "src/auth.ts" },
      { content: [], details: { diff: "--- a\n+++ b\n+line1\n+line2\n-old\n" } },
      "/repo/argo-cd",
    );
    assert.equal(edit.summary, "auth.ts");
    assert.equal(edit.context, "src/");
    assert.deepEqual(edit.diffStats, { added: 2, removed: 1 });
  });

  it("formats durations cleanly and omits sub-100ms completed calls", () => {
    assert.equal(formatDuration(0), "");
    assert.equal(formatDuration(40), "");
    assert.equal(formatDuration(99), "");
    assert.equal(formatDuration(100), "0.1s");
    assert.equal(formatDuration(420), "0.4s");
    assert.equal(formatDuration(1500), "1.5s");
    assert.equal(formatDuration(12_400), "12s");
    assert.equal(formatDuration(65_000), "1m05s");
    assert.equal(formatDuration(0, true), "0s");
    assert.equal(formatDuration(1500, true), "1s");
    assert.equal(formatDuration(undefined), "");
  });
});

describe("ToolRunTracker grouping & interaction", () => {
  it("folds consecutive multi-turn tool calls into one tight leader block", () => {
    const tracker = new ToolRunTracker();
    tracker.setTuiActive(true, true);

    const calls = [
      { id: "c1", name: "bash", args: { command: "git log; git status | head; ls; rg foo | head" }, err: true },
      { id: "c2", name: "read", args: { path: "CHANGELOG.md" }, err: false },
      { id: "c3", name: "read", args: { path: "a/b/c/d/e/f/user-management/index.md" }, err: false },
      { id: "c4", name: "bash", args: { command: "git log | head; git show | grep auth | head" }, err: false },
    ];

    // Turn 1: assistant has no visible text (tool-only), emits c1 and c2
    tracker.onMessageStart({ role: "assistant", content: [] });
    tracker.onMessageUpdate({
      role: "assistant",
      content: calls.slice(0, 2).map((c) => ({ type: "toolCall", id: c.id, name: c.name, arguments: c.args })),
    });
    tracker.onMessageEnd({
      role: "assistant",
      content: calls.slice(0, 2).map((c) => ({ type: "toolCall", id: c.id, name: c.name, arguments: c.args })),
    });

    // Turn 2: assistant has hidden thinking + c3 and c4 (should stay in SAME run!)
    tracker.onMessageStart({ role: "assistant", content: [{ type: "thinking", thinking: "hmm" }] });
    tracker.onMessageUpdate({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "hmm" },
        ...calls.slice(2).map((c) => ({ type: "toolCall", id: c.id, name: c.name, arguments: c.args })),
      ],
    });
    tracker.onMessageEnd({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "hmm" },
        ...calls.slice(2).map((c) => ({ type: "toolCall", id: c.id, name: c.name, arguments: c.args })),
      ],
    });

    let leaderInvalidated = 0;
    const baseRenderers: ToolRenderers = {
      renderCall: (args) => new Text(`FULL CALL: ${JSON.stringify(args)}`, 0, 0),
      renderResult: (res) => new Text(`FULL RESULT: ${(res.content[0] as { text?: string })?.text ?? ""}`, 0, 0),
    };

    const components = calls.map((c, idx) => {
      const state = {};
      const ctx = makeContext({
        toolCallId: c.id,
        args: c.args,
        isError: c.err,
        isPartial: false,
        durationMs: 120,
        state,
        invalidate: idx === 0 ? () => { leaderInvalidated++; } : () => {},
      });
      const callComp = tracker.renderCall(c.name, c.args, mockTheme, ctx, baseRenderers);
      const resComp = tracker.renderResult(
        c.name,
        { content: [{ type: "text", text: `out-${c.id}` }], details: {} },
        { expanded: false, isPartial: false },
        mockTheme,
        ctx,
        baseRenderers,
      );
      return { callComp, resComp, ctx };
    });

    // Leader renders 4 rows + 1 inline failure preview under c1 = 5 lines, capped at MAX_ROW_WIDTH
    for (const width of [50, 80, 110, 140, 220]) {
      const leaderLines = components[0]!.callComp.render(width);
      assert.equal(leaderLines.length, 5, `expected 5 lines at width ${width}`);
      for (const line of leaderLines) {
        assert.ok(visibleWidth(line) <= Math.min(width, MAX_ROW_WIDTH), `line overflowed cap at width ${width}: ${visibleWidth(line)}`);
      }
      // Followers render 0 lines
      for (let i = 1; i < components.length; i++) {
        assert.deepEqual(components[i]!.callComp.render(width), []);
        assert.deepEqual(components[i]!.resComp.render(width), []);
      }
    }

    // Verify visual content at width 105
    const rendered = components[0]!.callComp.render(105).map(stripAnsi);
    assert.match(rendered[0]!, /^ bash\s+git log, status; ls; ripgrep \/foo\/\s+failed\s+0\.1s $/);
    assert.match(rendered[1]!, /^ └ out-c1$/);
    assert.match(rendered[2]!, /^ read\s+CHANGELOG\.md\s+argo-cd\/\s+done\s+0\.1s $/);
    assert.match(rendered[3]!, /^ read\s+index\.md\s+user-management\/\s+done\s+0\.1s $/);
    assert.match(rendered[4]!, /^ bash\s+git log; git show \| grep \/auth\/\s+done\s+0\.1s $/);

    // Clicking row at y=2 (CHANGELOG.md) expands ONLY CHANGELOG.md inline
    const beforeInvalidate = leaderInvalidated;
    const clickRes = components[0]!.callComp.handleMouse?.({
      type: "click",
      button: "left",
      x: 10,
      y: 2,
      screenX: 10,
      screenY: 2,
      width: 105,
      height: 5,
      shift: false,
      ctrl: false,
      alt: false,
    });
    assert.deepEqual(clickRes, { handled: true });
    assert.ok(leaderInvalidated > beforeInvalidate);

    const expandedLines = components[0]!.callComp.render(105).map(stripAnsi);
    assert.ok(expandedLines.some((l) => l.includes("FULL RESULT: out-c2")));
    assert.ok(!expandedLines.some((l) => l.includes("FULL RESULT: out-c1")));

    // Clicking the failure preview line at y=1 expands c1 and replaces the preview with full body
    components[0]!.callComp.handleMouse?.({
      type: "click",
      button: "left",
      x: 5,
      y: 1,
      screenX: 5,
      screenY: 1,
      width: 105,
      height: 5,
      shift: false,
      ctrl: false,
      alt: false,
    });
    const expandedFailLines = components[0]!.callComp.render(105).map(stripAnsi);
    assert.ok(expandedFailLines.some((l) => l.includes("FULL RESULT: out-c1")));
    assert.ok(!expandedFailLines.some((l) => l.includes("└ out-c1")));

    // Standalone / HTML export with a different context.state does not mutate live TUI group
    const exportCtx = makeContext({
      toolCallId: "c2",
      args: calls[1]!.args,
      state: {}, // distinct object from TUI's state
      showImages: false,
    });
    const exportComp = tracker.renderCall("read", calls[1]!.args, mockTheme, exportCtx, baseRenderers);
    assert.equal(exportComp.render(100).length, 1);
    // Live group follower still returns []
    assert.deepEqual(components[1]!.callComp.render(105), []);

    tracker.dispose();
  });

  it("splits groups when assistant emits visible text or a tool returns an image", () => {
    const tracker = new ToolRunTracker();
    tracker.setTuiActive(true, true);

    tracker.onMessageStart({ role: "assistant", content: [] });
    tracker.onMessageUpdate({
      role: "assistant",
      content: [{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "ls" } }],
    });
    tracker.onMessageEnd({
      role: "assistant",
      content: [{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "ls" } }],
    });

    // Next assistant message has text before tool call t2 -> must start a new group
    tracker.onMessageStart({ role: "assistant", content: [{ type: "text", text: "Checking file:" }] });
    tracker.onMessageUpdate({
      role: "assistant",
      content: [
        { type: "text", text: "Checking file:" },
        { type: "toolCall", id: "t2", name: "read", arguments: { path: "pic.png" } },
        { type: "toolCall", id: "t3", name: "bash", arguments: { command: "pwd" } },
      ],
    });

    const c1 = tracker.renderCall("bash", { command: "ls" }, mockTheme, makeContext({ toolCallId: "t1" }), undefined);
    const c2Ctx = makeContext({ toolCallId: "t2", args: { path: "pic.png" }, showImages: true });
    const c2 = tracker.renderCall("read", { path: "pic.png" }, mockTheme, c2Ctx, undefined);
    const c3Ctx = makeContext({ toolCallId: "t3", args: { command: "pwd" } });
    const c3 = tracker.renderCall("bash", { command: "pwd" }, mockTheme, c3Ctx, undefined);

    // t1 is its own run (1 row)
    assert.equal(c1.render(80).length, 1);
    // t2 initially leads [t2, t3] (2 rows)
    assert.equal(c2.render(80).length, 2);
    assert.equal(c3.render(80).length, 0);

    // Now t2 returns an image -> t2 isolates itself, t3 becomes leader of its own run!
    tracker.renderResult(
      "read",
      { content: [{ type: "image", data: "abc", mimeType: "image/png" }], details: {} },
      { expanded: false, isPartial: false },
      mockTheme,
      c2Ctx,
      undefined,
    );
    const c3After = tracker.renderCall("bash", { command: "pwd" }, mockTheme, c3Ctx, undefined);
    assert.equal(c2.render(80).length, 1);
    assert.equal(c3After.render(80).length, 1);

    tracker.dispose();
  });

  it("aligns directory, +/- diff stats, status, and duration on exact column rails", () => {
    const tracker = new ToolRunTracker();
    tracker.setTuiActive(true, true);

    const makeDiff = (added: number, removed: number) =>
      ["--- a", "+++ b", ...Array(added).fill("+a"), ...Array(removed).fill("-r")].join("\n");

    const entries = [
      { id: "e1", name: "edit", args: { path: "extensions/tool-summary.ts" }, diff: makeDiff(27, 22), ms: 40 },
      { id: "e2", name: "edit", args: { path: "extensions/minimal.ts" }, diff: makeDiff(3, 9), ms: 20 },
      { id: "e3", name: "edit", args: { path: "tests/minimal.test.ts" }, diff: makeDiff(21, 20), ms: 30 },
      { id: "e4", name: "bash", args: { command: "node a; cat b; $TSC c; rm d; pre-commit e" }, diff: undefined, ms: 1800 },
    ];

    tracker.onMessageStart({ role: "assistant", content: [] });
    tracker.onMessageUpdate({
      role: "assistant",
      content: entries.map((e) => ({ type: "toolCall", id: e.id, name: e.name, arguments: e.args })),
    });

    let leader;
    for (const e of entries) {
      const ctx = makeContext({ toolCallId: e.id, args: e.args, durationMs: e.ms, cwd: "/repo/pi-minimal-prompt" });
      const comp = tracker.renderCall(e.name, e.args, mockTheme, ctx, undefined);
      tracker.renderResult(
        e.name,
        { content: [], details: e.diff ? { diff: e.diff } : {} },
        { expanded: false, isPartial: false },
        mockTheme,
        ctx,
        undefined,
      );
      if (!leader) leader = comp;
    }

    const lines = leader!.render(100).map(stripAnsi);
    assert.equal(lines.length, 4);
    // All four rows must align `done` at the exact same column
    const doneCols = lines.map((l) => l.indexOf("done"));
    assert.equal(new Set(doneCols).size, 1);
    // All three edits must align the directory column and the `-` column
    const dirCols = [lines[0]!.indexOf("extensions/"), lines[1]!.indexOf("extensions/"), lines[2]!.indexOf("tests/")];
    assert.equal(new Set(dirCols).size, 1);
    // Instant edits (<100ms) omit duration while preserving right rail alignment with 1.8s bash row
    assert.match(lines[0]!, /extensions\/\s+\+27 -22\s+done\s+ $/);
    assert.match(lines[1]!, /extensions\/\s+\+3  -9\s+done\s+ $/);
    assert.match(lines[2]!, /tests\/\s+\+21 -20\s+done\s+ $/);
    assert.match(lines[3]!, /node a; \$TSC; pre-commit e\s+done\s+1\.8s $/);

    // Wide terminal (220 cols) caps layout width to MAX_ROW_WIDTH
    const wideLines = leader!.render(220).map(stripAnsi);
    for (const line of wideLines) {
      assert.equal(visibleWidth(line), MAX_ROW_WIDTH);
    }

    tracker.dispose();
  });

  it("truncates inline error previews strictly before the right-side tool columns", () => {
    const tracker = new ToolRunTracker();
    tracker.setTuiActive(true, true);

    const makeDiff = (added: number, removed: number) =>
      ["--- a", "+++ b", ...Array(added).fill("+a"), ...Array(removed).fill("-r")].join("\n");

    tracker.onMessageStart({ role: "assistant", content: [] });
    tracker.onMessageUpdate({
      role: "assistant",
      content: [
        { type: "toolCall", id: "m1", name: "edit", arguments: { path: "extensions/tool-summary.ts" } },
        { type: "toolCall", id: "m2", name: "bash", arguments: { command: '"$TSC" -p tsconfig.json' } },
      ],
    });

    const editCtx = makeContext({ toolCallId: "m1", args: { path: "extensions/tool-summary.ts" }, durationMs: 20 });
    const leader = tracker.renderCall("edit", editCtx.args, mockTheme, editCtx, undefined);
    tracker.renderResult(
      "edit",
      { content: [], details: { diff: makeDiff(1, 1) } },
      { expanded: false, isPartial: false },
      mockTheme,
      editCtx,
      undefined,
    );

    const failCtx = makeContext({
      toolCallId: "m2",
      args: { command: '"$TSC" -p tsconfig.json' },
      isError: true,
      durationMs: 500,
    });
    tracker.renderCall("bash", failCtx.args, mockTheme, failCtx, undefined);
    tracker.renderResult(
      "bash",
      {
        content: [
          {
            type: "text",
            text: "pi/.pi/agent/packages/pi-minimal-prompt/tests/minimal.test.ts(485,33): error TS7006: Parameter 'l' implicitly has an 'any' type.\nCommand exited with code 2",
          },
        ],
        details: {},
      },
      { expanded: false, isPartial: false },
      mockTheme,
      failCtx,
      undefined,
    );

    const lines = leader.render(140).map(stripAnsi);
    assert.equal(lines.length, 3);
    const dirCol = lines[0]!.indexOf("extensions/");
    const failedCol = lines[1]!.indexOf("failed");
    const previewLine = lines[2]!;
    assert.ok(previewLine.startsWith(" └ exit 2: "));
    assert.ok(previewLine.endsWith("…"));
    // Preview must stop with at least a 2-space gutter before the first right-side column (`extensions/`)
    assert.ok(
      visibleWidth(previewLine) <= dirCol - 2,
      `preview width ${visibleWidth(previewLine)} spilled past context col ${dirCol}`,
    );
    assert.ok(visibleWidth(previewLine) < failedCol);

    tracker.dispose();
  });

  it("styles done status as muted while keeping failed and running prominent", () => {
    const colorTracker: Array<{ color: string; text: string }> = [];
    const spyTheme = {
      fg: (color: string, text: string) => {
        colorTracker.push({ color, text });
        return text;
      },
      bg: (_color: string, text: string) => text,
      bold: (text: string) => text,
    } as unknown as Theme;

    const tracker = new ToolRunTracker();
    tracker.setTuiActive(true, true);
    tracker.onMessageStart({ role: "assistant", content: [] });
    tracker.onMessageUpdate({
      role: "assistant",
      content: [
        { type: "toolCall", id: "s1", name: "bash", arguments: { command: "git status" } },
        { type: "toolCall", id: "s2", name: "bash", arguments: { command: "pnpm test" } },
        { type: "toolCall", id: "s3", name: "bash", arguments: { command: "pnpm build" } },
      ],
    });

    const c1 = tracker.renderCall("bash", { command: "git status" }, spyTheme, makeContext({ toolCallId: "s1", isError: false, isPartial: false }), undefined);
    tracker.renderCall("bash", { command: "pnpm test" }, spyTheme, makeContext({ toolCallId: "s2", isError: true, isPartial: false }), undefined);
    tracker.renderCall("bash", { command: "pnpm build" }, spyTheme, makeContext({ toolCallId: "s3", isError: false, isPartial: true }), undefined);

    colorTracker.length = 0;
    c1.render(100);
    assert.ok(colorTracker.some((c) => c.color === "muted" && c.text.trim() === "done"));
    assert.ok(colorTracker.some((c) => c.color === "error" && c.text.trim() === "failed"));
    assert.ok(colorTracker.some((c) => c.color === "warning" && c.text.trim() === "running"));

    tracker.dispose();
  });
});
