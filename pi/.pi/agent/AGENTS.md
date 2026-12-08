# Personal workflow preferences

- Use `wt` (worktrunk) instead of raw `git worktree` commands. Check `wt --help` or subcommand help before unfamiliar operations.
- Never create a GitHub issue just to satisfy a PR template or checklist; leave issue links/items unchecked unless explicitly asked to open an issue.
- Never add public thank-you messages, contributor shout-outs, or `@mentions` to PR descriptions or comments unless explicitly asked—even if a repo convention requests them. Keep attribution factual (source links, license notices, `Co-authored-by` trailers).
- Batch independent read-only calls (`read`, `rg`, `git status`/`diff`) into one turn instead of single-tool streaks.
- Bound command outputs: pass `--max-columns 200 --max-columns-preview` or `-l` in `node_modules/`, `dist/`, build outputs, or vendored code; filter/slice bulky outputs (`gh pr view --json`, `duckdb`, `wt list` in large repos); never run unbounded `find ~` / `find "$HOME"`.
- `gh pr diff <n>` does not accept `-- <path>` pathspecs; use `git diff` in a worktree or filter `gh pr diff <n>` output.
