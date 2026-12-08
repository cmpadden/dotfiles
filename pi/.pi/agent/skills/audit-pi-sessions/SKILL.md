---
name: audit-pi-sessions
description: Audits Pi coding-agent session JSONL logs to identify token waste, context bloat, cache misses, system prompt/extension/skill overhead, bash/tool error hotspots, and unbatched tool streaks. Use when reviewing session efficiency, optimizing AGENTS.md or Pi extensions, or investigating high session spend.
compatibility: Requires Node.js (v20+) and read-only access to ~/.pi/agent/sessions.
---

# Audit Pi sessions

Investigate read-only. Never modify or delete session files. Report aggregate metrics and bounded, redacted previews only—never dump raw JSONL, full prompts, secrets, or customer payloads into context or public PR descriptions.

## 1. Run the bundled analyzer

Run `scripts/audit-sessions.mjs` relative to this skill directory. By default it scans `~/.pi/agent/sessions` for the last 7 days and excludes the current session (`PI_SESSION_FILE` / `PI_SESSION_ID`).

Common scopes:

```bash
# Last 7 days across all working directories (default)
node scripts/audit-sessions.mjs

# Specific repo/cwd over a longer window
node scripts/audit-sessions.mjs --cwd ~/src/dotfiles --since 60d

# All historical sessions for one cwd
node scripts/audit-sessions.mjs --cwd my-project --all --top 15

# Single session or structured JSON for targeted follow-up
node scripts/audit-sessions.mjs --session ~/.pi/agent/sessions/.../file.jsonl --json
```

If auditing a repo with long history, compare the recent window (e.g., last 7–30 days) against `--all` so recommendations target current bottlenecks rather than already-fixed ones.

## 2. Evaluate the five efficiency lenses

Use the script output to isolate the highest-ROI bottlenecks:

1. **Context growth, cache misses & sticky media**
   - Check cost/turn escalation in the `200–400k` and `400k+` context buckets and how rarely `/compact` ran.
   - Inspect full cache-miss attribution (`cacheRead == 0` at `>=10k` ctx):
     - `mid-loop (<60s)` misses signal provider cache eviction or prefix instability (check mid-session system mutations and model choice).
     - `after user reply (>=5m)` / `after long bash` / `after delegate` misses amplify cost when the parent session is already huge (`>200k`).
   - Check sticky images/screenshots with high `image-turns` carry scores.

2. **System prompt, extension & skill overhead**
   - Check average turn-1 input tokens per repo and total chars in loaded `AGENTS.md` files.
   - Flag **duplicate `AGENTS.md` files** loaded in the same session (e.g., symlinked paths under Stow).
   - Flag **zero-use registered tools** and **globally advertised skills with 0 uses**—their schemas/descriptions are paid on every turn.

3. **Tool & bash friction**
   - Review `bash` error categories and top recurring error signatures (broken linters, missing CLI binaries, wrong flags like `gh pr diff <n> -- <path>`, dirty-checkout churn, bare `rg` exit 1).
   - Check the **largest context-bloating tool outputs** (`>=20 KB`, ranked by `size × remaining turns`)—especially early-turn unbounded `rg`, `gh pr view --json`, or bundled-JS dumps.

4. **Parallelism, `read` & `edit` hygiene**
   - Look at single-call pure read-only turns and consecutive streaks (`>=3` turns).
   - Separate wasteful unmodified `read` re-reads (exact duplicates, overlapping slices) from normal post-edit verifications.
   - Check `bash` standalone `cat`/`sed -n`/`head`/`tail` file-read anti-patterns, `wt` vs raw `git worktree`, and `edit` error reasons.

5. **Sub-agent (`delegate`) & model economics**
   - Compare parent vs `delegate` cost/turn and cache hit rates by model. High-turn child workloads can be much cheaper and stickier on models with higher cache hit rates.

## 3. Drill down selectively (stay bounded)

Only inspect individual outlier sessions or active repo files when needed to confirm root cause:

- Read the relevant `AGENTS.md`, `pi/.pi/agent/settings.json`, or extension source files in parallel.
- If inspecting a specific outlier `.jsonl` file (e.g., to see *why* a session ran `make lint` 15 times or what triggered a 50 KB dump), use a short `node -e` summary that extracts only timestamps, tool names, truncated args, and error lines—never `cat` or `read` the raw `.jsonl`.

## 4. Map findings to the right leverage layer

Prioritize fixes from highest leverage to lowest, and avoid bloating `AGENTS.md` to paper over broken tooling:

1. **Environment & repo defaults**: install missing linters, add scoped lint/format targets (`make lint FILES="..."`), fix chronic `.gitignore` noise.
2. **Pi config & extensions**: disable unused extensions (`"-extensions/..."` in `settings.json`), prune unused global skills, tune `pi-delegate.model`, tighten verbose extension tool schemas, or surface context/cost warnings earlier.
3. **Concise instructions (`AGENTS.md` / skills)**: keep `AGENTS.md` tight—only encode durable traps agents repeatedly rediscover (package test commands, Stow/worktree rules, CLI quirks, bounded search flags). Move rarely needed reference blocks into on-demand docs or skills rather than growing turn-1 prompt tokens.
4. **Session habits**: compact or start a fresh session before `200k` tokens (especially before multi-minute `delegate` waves or after visual screenshot iterations).

## 5. Report format

Structure the audit concisely:

1. **Scope & baseline table**: session count, date range, parent + `delegate` + aux spend, turns, tool error rate, cache hit rate, model split.
2. **Ranked findings (3–5 max)**: quantify each with exact calls, errors, bytes, tokens, or dollars from the script output.
3. **Prioritized recommendations**: group by leverage layer with concrete file/config targets. Ask before editing files unless the user already requested applying fixes.
4. **Public-PR hygiene**: if turning findings into commits or PRs in a public repo, strip private paths, session IDs, unreleased model names, tokens, and customer details.
