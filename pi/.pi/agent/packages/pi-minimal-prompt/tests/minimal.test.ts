import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import { type ToolRenderContext, ToolRunTracker } from "../extensions/minimal.ts";
import {
  analyzeBashCommand,
  extractErrorPreview,
  fillBgLine,
  formatDuration,
  splitPathDisplay,
  summarizeBashCommand,
  summarizeTool,
} from "../extensions/tool-summary.ts";
import {
  extractThinkingIntent,
  narrateToolActivity,
  WorkingStatusTracker,
} from "../extensions/working-status.ts";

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

    // Level 0 (collapsed): multi-tool run renders 3 full-width lines (1 internal pad above & below) across all widths
    for (const width of [50, 80, 110, 140, 220]) {
      const leaderLines = components[0]!.callComp.render(width);
      assert.equal(leaderLines.length, 3, `expected 3 padded rolling lines at width ${width}`);
      for (const line of leaderLines) {
        assert.equal(
          visibleWidth(line),
          width,
          `expected full-width strip at width ${width}, got ${visibleWidth(line)}`,
        );
      }
      assert.equal(stripAnsi(leaderLines[0]!).trim(), "");
      assert.equal(stripAnsi(leaderLines[2]!).trim(), "");
      // Followers render 0 lines
      for (let i = 1; i < components.length; i++) {
        assert.deepEqual(components[i]!.callComp.render(width), []);
        assert.deepEqual(components[i]!.resComp.render(width), []);
      }
    }

    // Active rolling line spotlights latest command + step count + failure badge + duration + status
    const rollingLine = stripAnsi(components[0]!.callComp.render(105)[1]!);
    assert.match(rollingLine, /^ ▸ 4 bash git log; git show \| grep \/auth\/ · 1 failed\s+0\.5s  done $/);

    // Closing the active run settles the summary into step breakdown
    tracker.closeActiveRun();
    const settledLine = stripAnsi(components[0]!.callComp.render(105)[1]!);
    assert.match(settledLine, /^ ▸ 4 steps\s+2 bash, 2 read · 1 failed\s+0\.5s  done $/);

    // Clicking anywhere on the folded 3-line summary band (including bottom padding) expands Level 1
    const beforeExpandInvalidate = leaderInvalidated;
    const expandClick = components[0]!.callComp.handleMouse?.({
      type: "click",
      button: "left",
      x: 10,
      y: 2,
      screenX: 10,
      screenY: 2,
      width: 105,
      height: 3,
      shift: false,
      ctrl: false,
      alt: false,
    });
    assert.deepEqual(expandClick, { handled: true });
    assert.ok(leaderInvalidated > beforeExpandInvalidate);

    const rendered = components[0]!.callComp.render(105).map(stripAnsi);
    assert.equal(rendered.length, 9); // top pad + header + spacer + 4 rows + 1 preview + bottom pad
    assert.equal(rendered[0]!.trim(), "");
    assert.match(rendered[1]!, /^ ▾ 4 steps\s+2 bash, 2 read · 1 failed\s+0\.5s  done   $/);
    assert.equal(rendered[2]!.trim(), "");
    assert.match(rendered[3]!, /^    bash\s+git log, status; ls; ripgrep \/foo\/\s+0\.1s  failed $/);
    assert.equal(rendered[4]!.trimEnd(), "    └ out-c1");
    assert.match(rendered[5]!, /^    read\s+CHANGELOG\.md\s+argo-cd\/\s+0\.1s  done   $/);
    assert.match(rendered[6]!, /^    read\s+index\.md\s+user-management\/\s+0\.1s  done   $/);
    assert.match(rendered[7]!, /^    bash\s+git log; git show \| grep \/auth\/\s+0\.1s  done   $/);
    assert.equal(rendered[8]!.trim(), "");
    // Duration and status rails align exactly across header and all member rows
    assert.equal(rendered[1]!.indexOf("0.5s"), rendered[3]!.indexOf("0.1s"));
    assert.equal(rendered[1]!.indexOf("done"), rendered[3]!.indexOf("failed"));
    assert.equal(rendered[1]!.indexOf("done"), rendered[5]!.indexOf("done"));

    // Clicking row at y=5 (CHANGELOG.md) expands Level 2 for ONLY CHANGELOG.md
    const beforeInvalidate = leaderInvalidated;
    const clickRes = components[0]!.callComp.handleMouse?.({
      type: "click",
      button: "left",
      x: 10,
      y: 5,
      screenX: 10,
      screenY: 5,
      width: 105,
      height: 9,
      shift: false,
      ctrl: false,
      alt: false,
    });
    assert.deepEqual(clickRes, { handled: true });
    assert.ok(leaderInvalidated > beforeInvalidate);

    const expandedLines = components[0]!.callComp.render(105).map(stripAnsi);
    assert.ok(expandedLines.some((l) => l.startsWith("    │ FULL RESULT: out-c2")));
    assert.ok(!expandedLines.some((l) => l.includes("FULL RESULT: out-c1")));

    // Clicking the failure preview line at y=4 expands c1 and replaces the preview with full body
    components[0]!.callComp.handleMouse?.({
      type: "click",
      button: "left",
      x: 5,
      y: 4,
      screenX: 5,
      screenY: 4,
      width: 105,
      height: 9,
      shift: false,
      ctrl: false,
      alt: false,
    });
    const expandedFailLines = components[0]!.callComp.render(105).map(stripAnsi);
    assert.ok(expandedFailLines.some((l) => l.startsWith("    │ FULL RESULT: out-c1")));
    assert.ok(!expandedFailLines.some((l) => l.includes("└ out-c1")));

    // Clicking the header line (y=1) collapses the entire chain back to the 3-line padded band
    components[0]!.callComp.handleMouse?.({
      type: "click",
      button: "left",
      x: 5,
      y: 1,
      screenX: 5,
      screenY: 1,
      width: 105,
      height: expandedFailLines.length,
      shift: false,
      ctrl: false,
      alt: false,
    });
    assert.equal(components[0]!.callComp.render(105).length, 3);

    // Global Ctrl+O (expanded: true) expands Level 1 chain without dumping raw stdout for all rows
    const ctrlOExpandedCtx = { ...components[0]!.ctx, expanded: true };
    tracker.renderCall(calls[0]!.name, calls[0]!.args, mockTheme, ctrlOExpandedCtx, baseRenderers);
    const ctrlOLines = components[0]!.callComp.render(105).map(stripAnsi);
    assert.equal(ctrlOLines.length, 9);
    assert.ok(!ctrlOLines.some((l) => l.includes("FULL RESULT:")));

    // Global Ctrl+O off (expanded: false) folds back to the 3-line padded band
    const ctrlOCollapsedCtx = { ...components[0]!.ctx, expanded: false };
    tracker.renderCall(calls[0]!.name, calls[0]!.args, mockTheme, ctrlOCollapsedCtx, baseRenderers);
    assert.equal(components[0]!.callComp.render(105).length, 3);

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

    // t1 is its own run (3-line padded single-tool card)
    assert.equal(c1.render(80).length, 3);
    // t2 initially leads [t2, t3] (3-line padded band when folded, 0 for follower)
    assert.equal(c2.render(80).length, 3);
    assert.match(stripAnsi(c2.render(80)[1]!), /^ ▸ 2\s+/);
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
    assert.equal(c2.render(80).length, 3);
    assert.match(stripAnsi(c2.render(80)[1]!), /^ read\s+pic\.png/);
    assert.equal(c3After.render(80).length, 3);
    assert.match(stripAnsi(c3After.render(80)[1]!), /^ bash\s+pwd/);

    tracker.dispose();
  });

  it("aligns directory, +/- diff stats, status, and duration on exact column rails when expanded", () => {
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
      const ctx = makeContext({
        toolCallId: e.id,
        args: e.args,
        durationMs: e.ms,
        cwd: "/repo/pi-minimal-prompt",
        expanded: true,
      });
      const comp = tracker.renderCall(e.name, e.args, mockTheme, ctx, undefined);
      tracker.renderResult(
        e.name,
        { content: [], details: e.diff ? { diff: e.diff } : {} },
        { expanded: true, isPartial: false },
        mockTheme,
        ctx,
        undefined,
      );
      if (!leader) leader = comp;
    }

    const lines = leader!.render(100).map(stripAnsi);
    assert.equal(lines.length, 8); // top pad + 1 header + spacer + 4 rows + bottom pad
    assert.equal(lines[0]!.trim(), "");
    assert.match(lines[1]!, /^ ▾ 4 steps\s+3 edit, 1 bash\s+\+51 -51  1\.9s  done $/);
    assert.equal(lines[2]!.trim(), "");
    assert.equal(lines[7]!.trim(), "");
    const memberLines = lines.slice(3, 7);
    // Header and all four member rows must align `done` at the exact same column
    const doneCols = [lines[1]!, ...memberLines].map((l) => l.indexOf("done"));
    assert.equal(new Set(doneCols).size, 1);
    // Header and bash row must align duration at the exact same column
    assert.equal(lines[1]!.indexOf("1.9s"), memberLines[3]!.indexOf("1.8s"));
    // Header and all three edits must align `+` / `-` diff rails at the exact same column
    const plusCols = [lines[1]!.indexOf("+51"), memberLines[0]!.indexOf("+27"), memberLines[2]!.indexOf("+21")];
    assert.equal(new Set(plusCols).size, 1);
    const minusCols = [lines[1]!.indexOf("-51"), memberLines[0]!.indexOf("-22"), memberLines[1]!.indexOf("-9") - 1, memberLines[2]!.indexOf("-20")];
    assert.equal(new Set(minusCols).size, 1);
    // All three edits must align the directory column
    const dirCols = [memberLines[0]!.indexOf("extensions/"), memberLines[1]!.indexOf("extensions/"), memberLines[2]!.indexOf("tests/")];
    assert.equal(new Set(dirCols).size, 1);
    // Instant edits (<100ms) omit duration while preserving right rail alignment with 1.8s bash row
    assert.match(memberLines[0]!, /extensions\/\s+\+27 -22        done $/);
    assert.match(memberLines[1]!, /extensions\/\s+\+3  -9        done $/);
    assert.match(memberLines[2]!, /tests\/\s+\+21 -20        done $/);
    assert.match(memberLines[3]!, /node a; \$TSC; pre-commit e\s+1\.8s  done $/);

    // Wide terminal (220 cols) spans full terminal width to match status bar and user bubbles
    const wideLines = leader!.render(220).map(stripAnsi);
    for (const line of wideLines) {
      assert.equal(visibleWidth(line), 220);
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

    const editCtx = makeContext({
      toolCallId: "m1",
      args: { path: "extensions/tool-summary.ts" },
      durationMs: 20,
      expanded: true,
    });
    const leader = tracker.renderCall("edit", editCtx.args, mockTheme, editCtx, undefined);
    tracker.renderResult(
      "edit",
      { content: [], details: { diff: makeDiff(1, 1) } },
      { expanded: true, isPartial: false },
      mockTheme,
      editCtx,
      undefined,
    );

    const failCtx = makeContext({
      toolCallId: "m2",
      args: { command: '"$TSC" -p tsconfig.json' },
      isError: true,
      durationMs: 500,
      expanded: true,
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
      { expanded: true, isPartial: false },
      mockTheme,
      failCtx,
      undefined,
    );

    const lines = leader.render(140).map(stripAnsi);
    assert.equal(lines.length, 7); // top pad + 1 header + spacer + 2 rows + 1 preview + bottom pad
    const dirCol = lines[3]!.indexOf("extensions/");
    const failedCol = lines[4]!.indexOf("failed");
    const previewLine = lines[5]!;
    assert.equal(visibleWidth(previewLine), 140);
    const previewText = previewLine.trimEnd();
    assert.ok(previewText.startsWith("    └ exit 2: "));
    assert.ok(previewText.endsWith("…"));
    // Preview text must stop with at least a 2-space gutter before the first right-side column (`extensions/`)
    assert.ok(
      visibleWidth(previewText) <= dirCol - 2,
      `preview width ${visibleWidth(previewText)} spilled past context col ${dirCol}`,
    );
    assert.ok(visibleWidth(previewText) < failedCol);

    tracker.dispose();
  });

  it("fills run summary strip with toolPendingBg and keeps status colors distinct", () => {
    const colorTracker: Array<{ color: string; text: string }> = [];
    const bgTracker: string[] = [];
    const spyTheme = {
      fg: (color: string, text: string) => {
        colorTracker.push({ color, text });
        return text;
      },
      bg: (color: string, text: string) => {
        bgTracker.push(color);
        return text;
      },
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

    const c1 = tracker.renderCall("bash", { command: "git status" }, spyTheme, makeContext({ toolCallId: "s1", isError: false, isPartial: false, expanded: true }), undefined);
    tracker.renderCall("bash", { command: "pnpm test" }, spyTheme, makeContext({ toolCallId: "s2", isError: true, isPartial: false, expanded: true }), undefined);
    tracker.renderCall("bash", { command: "pnpm build" }, spyTheme, makeContext({ toolCallId: "s3", isError: false, isPartial: true, expanded: true }), undefined);

    colorTracker.length = 0;
    bgTracker.length = 0;
    const expanded = c1.render(100);
    assert.equal(expanded.length, 7); // top pad + header + spacer + 3 rows + bottom pad
    // padLine + header + 3 rows all use toolPendingBg
    assert.deepEqual(bgTracker, ["toolPendingBg", "toolPendingBg", "toolPendingBg", "toolPendingBg", "toolPendingBg"]);
    assert.equal(expanded[0], expanded[2]);
    assert.equal(expanded[0], expanded[6]);
    assert.ok(colorTracker.some((c) => c.color === "muted" && c.text === "▾"));
    // Individual tool rows do not render a caret
    assert.ok(!colorTracker.some((c) => c.text === "▸"));
    assert.ok(colorTracker.some((c) => c.color === "muted" && c.text.trim() === "done"));
    assert.ok(colorTracker.some((c) => c.color === "error" && c.text.trim() === "failed"));
    assert.ok(colorTracker.some((c) => c.color === "warning" && c.text.trim() === "running"));

    // Collapsing wraps the summary line in 1 internal toolPendingBg line above and below
    tracker.toggleRunExpanded("s1");
    bgTracker.length = 0;
    const collapsed = c1.render(100);
    assert.equal(collapsed.length, 3);
    assert.deepEqual(bgTracker, ["toolPendingBg", "toolPendingBg"]);
    assert.equal(collapsed[0], collapsed[2]);

    tracker.dispose();
  });

  it("re-applies background across SGR resets without misreading RGB foreground channels", () => {
    const BG = "\x1b[48;2;40;40;50m";
    const ansiTheme = {
      getBgAnsi: () => BG,
      bg: (_color: string, text: string) => `${BG}${text}\x1b[49m`,
    } as unknown as Theme;

    const input = "\x1b[38;2;0;49;0mrgb\x1b[0m plain \x1b[49mbgreset\x1b[0;32mgreen";
    const filled = fillBgLine(input, 30, "toolPendingBg", ansiTheme);
    assert.ok(filled.includes(`\x1b[38;2;0;49;0mrgb\x1b[0m${BG}`));
    assert.ok(!filled.includes(`\x1b[38;2;0;49;0m${BG}`));
    assert.ok(filled.includes(`\x1b[49m${BG}bgreset\x1b[0;32m${BG}green`));
  });
});

describe("working status narration", () => {
  it("extracts latest bold or ATX heading from thinking stream", () => {
    const thinking = [
      "**Reading tool-summary.ts**",
      "Let's inspect how the columns align.",
      "```ts",
      "**not a heading inside code**",
      "```",
      "**Fixing command -v parsing:**",
      "Need to stop unwrapping command -v.",
    ].join("\n");
    assert.deepEqual(extractThinkingIntent(thinking), {
      text: "Fixing command -v parsing",
      isHeading: true,
    });

    assert.deepEqual(extractThinkingIntent("### Checking test failures\nThe assertion failed."), {
      text: "Checking test failures",
      isHeading: true,
    });
  });

  it("extracts clean prose intent when no headings are present", () => {
    assert.deepEqual(
      extractThinkingIntent("Okay, let me inspect `tool-summary.ts` to see how width is capped.\n"),
      { text: "Inspect tool-summary.ts to see how width is capped", isHeading: false },
    );
    // Avoids half-baked tiny fragments while streaming
    assert.equal(extractThinkingIntent("Hmm..."), undefined);
  });

  it("narrates single and parallel tool activity cleanly", () => {
    assert.equal(
      narrateToolActivity([{ toolName: "read", args: { path: "benchmarks/benchmarks-hub.tsx", offset: 1, limit: 20 } }], "/repo"),
      "Reading benchmarks-hub.tsx:1-20",
    );
    assert.equal(
      narrateToolActivity([{ toolName: "bash", args: { command: "cd /repo/wt && pnpm test" } }], "/repo/main"),
      "Running pnpm test in /repo/wt/",
    );
    assert.equal(
      narrateToolActivity(
        [
          { toolName: "read", args: { path: "a.ts" } },
          { toolName: "read", args: { path: "b.ts" } },
          { toolName: "read", args: { path: "c.ts" } },
        ],
        "/repo",
      ),
      "Reading 3 files (a.ts, …)",
    );
  });

  it("tracks lifecycle transitions and combines thinking intent with active tool", () => {
    let clock = 1000;
    const emitted: Array<string | undefined> = [];
    const apply = (msg: string | undefined) => emitted.push(msg);

    const status = new WorkingStatusTracker({ now: () => clock });
    status.onAgentStart("/repo");
    status.sync(apply);
    assert.equal(emitted[emitted.length - 1], "Thinking");

    status.onAssistantEvent({ type: "thinking_delta", delta: "**Checking test failures**\n" }, "/repo");
    status.sync(apply);
    assert.equal(emitted[emitted.length - 1], "Checking test failures");

    // Duplicate sync does not emit again
    const countBefore = emitted.length;
    status.sync(apply);
    assert.equal(emitted.length, countBefore);

    status.onToolStart("t1", "bash", { command: "pnpm test" }, "/repo");
    status.sync(apply);
    assert.equal(emitted[emitted.length - 1], "Checking test failures · Running pnpm test");

    status.onToolEnd("t1");
    status.sync(apply);
    assert.equal(emitted[emitted.length - 1], "Checking test failures");

    status.onAssistantEvent({ type: "text_delta", delta: "Fixed the issue." }, "/repo");
    status.sync(apply);
    assert.equal(emitted[emitted.length - 1], "Responding");

    status.clear(apply);
    assert.equal(emitted[emitted.length - 1], undefined);
  });
});
