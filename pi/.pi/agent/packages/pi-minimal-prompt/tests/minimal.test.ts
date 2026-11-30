import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import { type ToolRenderContext, ToolRunTracker } from "../extensions/minimal.ts";
import {
  formatDuration,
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

describe("summarizeBashCommand", () => {
  it("condenses compound pipelines into command topology", () => {
    const cmd =
      'git log --oneline -n 5; git status -s | head -n 20; ls -la; rg "auth|sso" docs/ | head -n 10; ls src | grep foo; ls docs | grep bar';
    assert.equal(
      summarizeBashCommand(cmd),
      "git; git | head; ls; ripgrep | head; ls | grep; ls | grep",
    );
  });

  it("unwraps rtk, rtk proxy, env, sudo, timeout, and env assignments", () => {
    assert.equal(
      summarizeBashCommand("FOO=1 rtk git status -s && rtk proxy rg -n auth src/ | head -n 5"),
      "git; ripgrep | head",
    );
    assert.equal(
      summarizeBashCommand("env -u DEBUG BAR=2 timeout 10s sudo -n make test"),
      "make test",
    );
  });

  it("keeps subcommand for single subcommand tools", () => {
    assert.equal(summarizeBashCommand("git -C /tmp status --short"), "git status");
    assert.equal(summarizeBashCommand("make lint"), "make lint");
    assert.equal(summarizeBashCommand("rg -n foo src/"), "ripgrep");
  });

  it("ignores pipes/semicolons inside quotes and skips heredoc bodies", () => {
    assert.equal(
      summarizeBashCommand('rg "a | b; c" file.txt | tail -n 5'),
      "ripgrep | tail",
    );
    const heredoc = "cat <<'EOF' | grep foo\nnot_a_cmd | fake; bogus\nEOF\ngit status";
    assert.equal(summarizeBashCommand(heredoc), "cat | grep; git");
  });

  it("ignores quoted-value variable assignments and shell setup builtins", () => {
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
    assert.equal(summarizeBashCommand(script), "cat; $TSC; rm");
  });

  it("handles empty or partial commands", () => {
    assert.equal(summarizeBashCommand(""), "...");
    assert.equal(summarizeBashCommand(undefined), "...");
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

  it("formats durations cleanly with units", () => {
    assert.equal(formatDuration(0), "0.0s");
    assert.equal(formatDuration(420), "0.4s");
    assert.equal(formatDuration(1500), "1.5s");
    assert.equal(formatDuration(12_400), "12s");
    assert.equal(formatDuration(65_000), "1m05s");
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

    // Leader renders all 4 rows with zero blank lines and no footer rule
    for (const width of [50, 80, 110, 140]) {
      const leaderLines = components[0]!.callComp.render(width);
      assert.equal(leaderLines.length, 4, `expected 4 rows at width ${width}`);
      for (const line of leaderLines) {
        assert.ok(visibleWidth(line) <= width, `line overflowed width ${width}: ${visibleWidth(line)}`);
      }
      // Followers render 0 lines
      for (let i = 1; i < components.length; i++) {
        assert.deepEqual(components[i]!.callComp.render(width), []);
        assert.deepEqual(components[i]!.resComp.render(width), []);
      }
    }

    // Verify visual content at width 105
    const rendered = components[0]!.callComp.render(105).map(stripAnsi);
    assert.match(rendered[0]!, /^ bash\s+git; git \| head; ls; ripgrep \| head\s+failed\s+0\.1s $/);
    assert.match(rendered[1]!, /^ read\s+CHANGELOG\.md\s+argo-cd\/\s+done\s+0\.1s $/);
    assert.match(rendered[2]!, /^ read\s+index\.md\s+user-management\/\s+done\s+0\.1s $/);
    assert.match(rendered[3]!, /^ bash\s+git \| head; git \| grep \| head\s+done\s+0\.1s $/);

    // Clicking row 1 (index 1 = CHANGELOG.md) expands ONLY row 1 inline
    const beforeInvalidate = leaderInvalidated;
    const clickRes = components[0]!.callComp.handleMouse?.({
      type: "click",
      button: "left",
      x: 10,
      y: 1,
      screenX: 10,
      screenY: 1,
      width: 105,
      height: 4,
      shift: false,
      ctrl: false,
      alt: false,
    });
    assert.deepEqual(clickRes, { handled: true });
    assert.ok(leaderInvalidated > beforeInvalidate);

    const expandedLines = components[0]!.callComp.render(105).map(stripAnsi);
    assert.ok(expandedLines.some((l) => l.includes("FULL RESULT: out-c2")));
    assert.ok(!expandedLines.some((l) => l.includes("FULL RESULT: out-c1")));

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
    assert.match(lines[0]!, /extensions\/\s+\+27 -22\s+done\s+0\.0s $/);
    assert.match(lines[1]!, /extensions\/\s+\+3  -9\s+done\s+0\.0s $/);
    assert.match(lines[2]!, /tests\/\s+\+21 -20\s+done\s+0\.0s $/);
    assert.match(lines[3]!, /node; cat; \$TSC; rm; pre-commit\s+done\s+1\.8s $/);

    tracker.dispose();
  });
});
