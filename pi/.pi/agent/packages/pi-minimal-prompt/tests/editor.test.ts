import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  computeBranchCost,
  contextUsageTone,
  formatContextUsage,
  formatTokenCount,
} from "../extensions/editor.ts";

describe("formatTokenCount & formatContextUsage", () => {
  it("formats token counts compactly", () => {
    assert.equal(formatTokenCount(850), "850");
    assert.equal(formatTokenCount(42_400), "42k");
    assert.equal(formatTokenCount(250_000), "250k");
    assert.equal(formatTokenCount(1_000_000), "1m");
    assert.equal(formatTokenCount(1_250_000), "1.3m");
  });

  it("handles full, partial, and post-compaction null context usage", () => {
    assert.equal(formatContextUsage(undefined), "");
    assert.equal(formatContextUsage({ tokens: null, contextWindow: 1_000_000, percent: null }), "");
    assert.equal(formatContextUsage({ tokens: 142_300, contextWindow: 1_000_000, percent: 14.23 }), "142k (14%)");
    assert.equal(formatContextUsage({ tokens: 80_000, contextWindow: 1_000_000, percent: null }), "80k");
    assert.equal(formatContextUsage({ tokens: null, contextWindow: 1_000_000, percent: 12.6 }), "13%");
  });
});

describe("contextUsageTone", () => {
  it("warns and errors on absolute token thresholds even on 1M context windows", () => {
    assert.equal(contextUsageTone(undefined), "text");
    assert.equal(contextUsageTone({ tokens: 149_999, contextWindow: 1_000_000, percent: 15 }), "text");
    assert.equal(contextUsageTone({ tokens: 150_000, contextWindow: 1_000_000, percent: 15 }), "warning");
    assert.equal(contextUsageTone({ tokens: 249_999, contextWindow: 1_000_000, percent: 25 }), "warning");
    assert.equal(contextUsageTone({ tokens: 250_000, contextWindow: 1_000_000, percent: 25 }), "error");
  });

  it("still warns and errors on percentage thresholds for smaller context windows", () => {
    assert.equal(contextUsageTone({ tokens: 70_000, contextWindow: 100_000, percent: 70 }), "warning");
    assert.equal(contextUsageTone({ tokens: 90_000, contextWindow: 100_000, percent: 90 }), "error");
  });
});

describe("computeBranchCost", () => {
  it("sums both assistant turns and toolResult usage (e.g. delegate children)", () => {
    const entries = [
      { type: "message", message: { role: "user", content: "hi" } },
      { type: "message", message: { role: "assistant", usage: { cost: { total: 0.12 } } } },
      { type: "message", message: { role: "toolResult", toolName: "bash", content: [] } },
      { type: "message", message: { role: "toolResult", toolName: "delegate", usage: { cost: { total: 0.45 } } } },
      { type: "message", message: { role: "assistant", usage: { cost: { total: 0.08 } } } },
      { type: "compaction", summary: "ok" },
    ] as unknown as SessionEntry[];

    assert.ok(Math.abs(computeBranchCost(entries) - 0.65) < 1e-9);
  });
});
