import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  aggregateSessions,
  analyzeSessionLines,
  classifyBashCommand,
  formatMarkdown,
  matchesCwdFilter,
  normalizeErrorSignature,
  parseArgs,
  sanitizePreview,
} from "./audit-sessions.mjs";

function makeSessionLines(entries) {
  return entries.map((e) => JSON.stringify(e));
}

describe("parseArgs", () => {
  it("excludes PI_SESSION_FILE and PI_SESSION_ID by default", () => {
    const opts = parseArgs([], {
      PI_SESSION_FILE: "/tmp/s1.jsonl",
      PI_SESSION_ID: "abc-123",
    });
    assert.equal(opts.excludePaths.has(path.resolve("/tmp/s1.jsonl")), true);
    assert.equal(opts.excludeIds.has("abc-123"), true);
  });

  it("includes current session when --include-current is passed", () => {
    const opts = parseArgs(["--include-current"], {
      PI_SESSION_FILE: "/tmp/s1.jsonl",
      PI_SESSION_ID: "abc-123",
    });
    assert.equal(opts.excludePaths.size, 0);
    assert.equal(opts.excludeIds.size, 0);
  });

  it("parses --since relative durations and --all", () => {
    const now = Date.parse("2026-12-07T00:00:00Z");
    const opts7d = parseArgs(["--since", "14d"], {}, now);
    assert.equal(opts7d.sinceMs, now - 14 * 86_400_000);

    const optsAll = parseArgs(["--all"], {}, now);
    assert.equal(optsAll.all, true);
    assert.equal(optsAll.sinceMs, null);
  });
});

describe("classifyBashCommand", () => {
  it("strips leading cd && and classifies pnpm/make/git/lint commands", () => {
    assert.equal(classifyBashCommand("cd ~/src/app && pnpm --filter web test").category, "test/build");
    assert.equal(classifyBashCommand("cd ~/src/app && pnpm run lint").category, "lint/format");
    assert.equal(classifyBashCommand("make lint FILES='a.sh'").category, "lint/format");
    assert.equal(classifyBashCommand("git status --short && git diff --stat").isReadOnly, true);
    assert.equal(classifyBashCommand("git add -A && git commit -m 'hi'").isReadOnly, false);
    assert.equal(classifyBashCommand("cat foo.txt").isFileReadAntiPattern, true);
    assert.equal(classifyBashCommand("rg foo bar | head -n 20").isFileReadAntiPattern, false);
    assert.equal(classifyBashCommand("git worktree list").isRawGitWorktree, true);
    assert.equal(classifyBashCommand("wt list").isWt, true);
  });
});

describe("normalizeErrorSignature & sanitizePreview", () => {
  it("normalizes edit errors into root causes", () => {
    assert.equal(
      normalizeErrorSignature("edit", "Could not find edits[2] in /Users/dev/foo.ts"),
      "edit: oldText not found (exact match drift)",
    );
    assert.equal(
      normalizeErrorSignature("edit", "Found 3 occurrences of oldText in foo.ts"),
      "edit: ambiguous oldText (multiple matches)",
    );
  });

  it("normalizes bare rg exit code 1", () => {
    assert.equal(
      normalizeErrorSignature("bash", "Command exited with code 1", "rg needle src/"),
      "rg/grep: exit code 1 (no matches)",
    );
  });

  it("redacts tokens in previews", () => {
    const fakeBearer = ["example", "bearer", "12345678"].join("_");
    const fakeKey = ["example", "key", "value"].join("_");
    const preview = sanitizePreview(`http -H 'Authorization: Bearer ${fakeBearer}' --api-key ${fakeKey} https://example.com`);
    assert.ok(!preview.includes(fakeBearer));
    assert.ok(!preview.includes(fakeKey));
    assert.ok(preview.includes("<redacted>"));
  });
});

describe("matchesCwdFilter", () => {
  it("matches by path substring or encoded directory name", () => {
    assert.equal(matchesCwdFilter("/Users/dev/src/dotfiles", "--Users-dev-src-dotfiles--", ["dotfiles"]), true);
    assert.equal(matchesCwdFilter("/Users/dev/src/app", "--Users-dev-src-app--", ["dotfiles"]), false);
  });
});

describe("analyzeSessionLines & aggregateSessions", () => {
  it("computes costs, cache misses, streaks, re-reads, system overhead, and delegate usage", () => {
    const t0 = Date.parse("2026-12-05T10:00:00Z");
    const lines = makeSessionLines([
      { type: "session", version: 3, id: "sess-1", timestamp: new Date(t0).toISOString(), cwd: "/Users/dev/src/demo" },
      {
        type: "message",
        id: "e0",
        parentId: null,
        timestamp: new Date(t0).toISOString(),
        message: {
          role: "system",
          content: "",
          sections: {
            project_context:
              '<project_instructions path="/Users/dev/.pi/agent/AGENTS.md">rule A</project_instructions>' +
              '<project_instructions path="/Users/dev/src/dotfiles/pi/.pi/agent/AGENTS.md">rule A</project_instructions>',
            skills:
              "<skills>" +
              "<skill><name>used-skill</name><description>desc 1</description><location>/Users/dev/.pi/agent/skills/used-skill/SKILL.md</location></skill>" +
              "<skill><name>unused-skill</name><description>desc 2</description><location>/Users/dev/.pi/agent/skills/unused-skill/SKILL.md</location></skill>" +
              "</skills>",
          },
          toolsAdded: [
            { name: "read", description: "read files", parameters: {} },
            { name: "bash", description: "run bash", parameters: {} },
            { name: "desktop", description: "unused desktop tool", parameters: { a: 1 } },
            { name: "delegate", description: "delegate", parameters: {} },
          ],
          timestamp: t0,
        },
      },
      { type: "message", id: "e1", parentId: "e0", timestamp: new Date(t0 + 1000).toISOString(), message: { role: "user", content: "audit please", timestamp: t0 + 1000 } },
      // Turn 1: single read (streak 1) reading a skill file
      {
        type: "message",
        id: "e2",
        parentId: "e1",
        timestamp: new Date(t0 + 2000).toISOString(),
        message: {
          role: "assistant",
          model: "test/model-a",
          usage: { input: 12000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 12100, cost: { input: 0.036, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.037 } },
          content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "/Users/dev/.pi/agent/skills/used-skill/SKILL.md", offset: 1, limit: 100 } }],
          timestamp: t0 + 2000,
        },
      },
      {
        type: "message",
        id: "e3",
        parentId: "e2",
        timestamp: new Date(t0 + 2100).toISOString(),
        message: { role: "toolResult", toolCallId: "tc1", toolName: "read", isError: false, durationMs: 10, content: [{ type: "text", text: "skill content" }], timestamp: t0 + 2100 },
      },
      // Turn 2: single read exact duplicate (streak 2) + mid-loop full cache miss (<60s)
      {
        type: "message",
        id: "e4",
        parentId: "e3",
        timestamp: new Date(t0 + 5000).toISOString(),
        message: {
          role: "assistant",
          model: "test/model-a",
          usage: { input: 25000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 25100, cost: { input: 0.075, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.076 } },
          content: [{ type: "toolCall", id: "tc2", name: "read", arguments: { path: "/Users/dev/.pi/agent/skills/used-skill/SKILL.md", offset: 1, limit: 100 } }],
          timestamp: t0 + 5000,
        },
      },
      {
        type: "message",
        id: "e5",
        parentId: "e4",
        timestamp: new Date(t0 + 5100).toISOString(),
        message: { role: "toolResult", toolCallId: "tc2", toolName: "read", isError: false, durationMs: 10, content: [{ type: "text", text: "skill content" }], timestamp: t0 + 5100 },
      },
      // Turn 3: single read-only bash (streak 3!) + large 25KB output + cache hit
      {
        type: "message",
        id: "e6",
        parentId: "e5",
        timestamp: new Date(t0 + 8000).toISOString(),
        message: {
          role: "assistant",
          model: "test/model-a",
          usage: { input: 1000, output: 100, cacheRead: 25000, cacheWrite: 0, totalTokens: 26100, cost: { input: 0.003, output: 0.001, cacheRead: 0.004, cacheWrite: 0, total: 0.008 } },
          content: [{ type: "toolCall", id: "tc3", name: "bash", arguments: { command: "rg needle src/" } }],
          timestamp: t0 + 8000,
        },
      },
      {
        type: "message",
        id: "e7",
        parentId: "e6",
        timestamp: new Date(t0 + 8500).toISOString(),
        message: { role: "toolResult", toolCallId: "tc3", toolName: "bash", isError: false, durationMs: 500, content: [{ type: "text", text: "x".repeat(25 * 1024) }], timestamp: t0 + 8500 },
      },
      // Turn 4: delegate call with child usage
      {
        type: "message",
        id: "e8",
        parentId: "e7",
        timestamp: new Date(t0 + 12000).toISOString(),
        message: {
          role: "assistant",
          model: "test/model-a",
          usage: { input: 2000, output: 200, cacheRead: 60000, cacheWrite: 0, totalTokens: 62200, cost: { input: 0.006, output: 0.002, cacheRead: 0.009, cacheWrite: 0, total: 0.017 } },
          content: [{ type: "toolCall", id: "tc4", name: "delegate", arguments: { task: "check stuff", label: "Check stuff" } }],
          timestamp: t0 + 12000,
        },
      },
      {
        type: "message",
        id: "e9",
        parentId: "e8",
        timestamp: new Date(t0 + 72000).toISOString(),
        message: {
          role: "toolResult",
          toolCallId: "tc4",
          toolName: "delegate",
          isError: false,
          durationMs: 60000,
          content: [{ type: "text", text: "done" }],
          details: { model: "test/child-b", turns: 5 },
          usage: { input: 1000, output: 500, cacheRead: 20000, cacheWrite: 0, totalTokens: 21500, cost: { total: 0.12 } },
          timestamp: t0 + 72000,
        },
      },
    ]);

    const sess = analyzeSessionLines(lines, { fileName: "test-session.jsonl" });
    assert.equal(sess.assistantTurns, 4);
    assert.equal(sess.userTurns, 1);
    assert.ok(Math.abs(sess.parentCost - 0.138) < 1e-6);
    assert.ok(Math.abs(sess.delegateCost - 0.12) < 1e-6);
    assert.equal(sess.reads.exactDuplicates, 1);
    assert.equal(sess.bashHygiene.unboundedRgLarge, 1);
    assert.deepEqual(sess.parallelism.readOnlyStreaks, [3]);
    assert.equal(sess.cacheMissCauses.get("mid-loop (<60s)")?.count, 1);
    assert.equal(sess.systemPrompt.duplicateProjectInstructions.length, 1);
    assert.equal(sess.skillsUsed.has("used-skill"), true);
    assert.equal(sess.skillsUsed.has("unused-skill"), false);

    const agg = aggregateSessions([sess], 5);
    assert.equal(agg.sessionCount, 1);
    assert.ok(Math.abs(agg.totalCost - 0.258) < 1e-6);
    assert.equal(agg.largeOutputs.length, 1);

    const md = formatMarkdown(agg, 5);
    assert.ok(md.includes("# Pi Session Audit (1 sessions"));
    assert.ok(md.includes("`desktop`"));
    assert.ok(md.includes("`unused-skill`"));
    assert.ok(md.includes("`used-skill`"));
    assert.ok(md.includes("Duplicate instructions loaded in same session"));
  });

  it("attributes pi.appendUsage(kind=delegate) entries without double-counting details.usage", () => {
    const t0 = Date.parse("2026-12-10T10:00:00Z");
    const childUsage = {
      input: 1000,
      output: 400,
      cacheRead: 5000,
      cacheWrite: 0,
      totalTokens: 6400,
      cost: { input: 0.01, output: 0.02, cacheRead: 0.01, cacheWrite: 0, total: 0.04 },
    };
    const lines = makeSessionLines([
      { type: "session", version: 3, id: "sess-usage", timestamp: new Date(t0).toISOString(), cwd: "/Users/dev/src/demo" },
      { type: "message", id: "u1", parentId: null, timestamp: new Date(t0).toISOString(), message: { role: "user", content: "delegate", timestamp: t0 } },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: new Date(t0 + 1000).toISOString(),
        message: {
          role: "assistant",
          model: "test/parent",
          usage: { input: 500, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 550, cost: { total: 0.01 } },
          content: [{ type: "toolCall", id: "tc1", name: "delegate", arguments: { task: "subtask", label: "Subtask" } }],
          timestamp: t0 + 1000,
        },
      },
      {
        type: "usage",
        id: "ug1",
        parentId: "a1",
        timestamp: new Date(t0 + 5000).toISOString(),
        kind: "delegate",
        provider: "vercel-ai-gateway",
        model: "openai/gpt-6.2-sol",
        note: "Subtask",
        usage: childUsage,
      },
      {
        type: "usage",
        id: "ug2",
        parentId: "ug1",
        timestamp: new Date(t0 + 6000).toISOString(),
        kind: "cache_warm",
        provider: "vercel-ai-gateway",
        model: "google/gemini-4-neon",
        usage: { input: 0, output: 0, cacheRead: 10000, cacheWrite: 0, totalTokens: 10000, cost: { total: 0.005 } },
      },
      {
        type: "message",
        id: "tr1",
        parentId: "ug2",
        timestamp: new Date(t0 + 7000).toISOString(),
        message: {
          role: "toolResult",
          toolCallId: "tc1",
          toolName: "delegate",
          isError: false,
          durationMs: 6000,
          content: [{ type: "text", text: "done" }],
          details: { model: "vercel-ai-gateway/openai/gpt-6.2-sol", turns: 3, usage: childUsage },
          timestamp: t0 + 7000,
        },
      },
    ]);

    const sess = analyzeSessionLines(lines, { fileName: "usage-entry.jsonl" });
    assert.ok(Math.abs(sess.parentCost - 0.01) < 1e-9);
    assert.ok(Math.abs(sess.delegateCost - 0.04) < 1e-9);
    assert.ok(Math.abs(sess.auxCost - 0.005) < 1e-9);
    assert.equal(sess.delegateStats.calls, 1);
    assert.equal(sess.delegateStats.turns, 3);
    assert.equal(sess.delegateStats.tokens.total, 6400);
    const modelRec = sess.delegateStats.byModel.get("vercel-ai-gateway/openai/gpt-6.2-sol");
    assert.ok(modelRec);
    assert.equal(modelRec.calls, 1);
    assert.equal(modelRec.turns, 3);
    assert.ok(Math.abs(modelRec.cost - 0.04) < 1e-9);
  });

  it("runs CLI cleanly when invoked through a symlinked path", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "audit-pi-test-"));
    try {
      const scriptPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "audit-sessions.mjs");
      const linkPath = path.join(tmp, "audit-link.mjs");
      fs.symlinkSync(scriptPath, linkPath);
      const out = execFileSync(process.execPath, [linkPath, "--sessions-dir", tmp], { encoding: "utf8" });
      assert.ok(out.includes("No matching sessions found"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
