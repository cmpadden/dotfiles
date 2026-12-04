# Contributor Guide

## Structure & Stow

GNU Stow-managed dotfiles repo: top-level dirs mirror `$HOME` (dirs starting with `_` are archives).
Stow links `$HOME` to the main checkout (`~/src/dotfiles`), not `wt` worktrees—verify worktree edits with unit tests or explicit config paths.
Expect pre-existing dirty files in the main checkout; never revert, reformat, or stage unrelated files (stage explicitly by path).
Never commit generated or machine-specific state (credentials, sessions, caches, `node_modules`); add runtime paths to `.gitignore`.

## Validation & formatting

Pre-commit runs YAML, whitespace/EOF, `gitleaks`, StyLua, Ghostty config, `bash -n`, `shfmt`, and `shellcheck`.
Run targeted checks while iterating, then validate once before committing:

```sh
make lint FILES="<touched files>"  # scoped pre-commit checks
make lint                          # all files (clean tree only)
```

When unrelated files are dirty, format only touched files (`shfmt -w -i 4`, `stylua --config-path .stylua.toml`, `uvx ruff format`) instead of repo-wide `make format`. Always audit the staged diff for secrets or machine-specific state.

## Package checks

- **`pi/`**: Config in `pi/.pi/agent/settings.json`; active extensions/packages/themes in `pi/.pi/agent/{extensions,packages,themes}`. Run `node --test <file>` or `npm test` / `npm run typecheck` inside the extension/package dir. When searching `pi/.pi/agent/install/`, pass `--max-columns 200 --max-columns-preview -g '!*.map'` (or `rg -l` + ranged `read`).
- **`hammerspoon/`**: Build/test via `hammerspoon/.hammerspoon/Makefile`. If IPC is unavailable (`hs -c` exits 69), run pure Lua tests with `luajit` (`hs={configdir="hammerspoon/.hammerspoon"}`). `hs -c 'hs.reload()'` drops its IPC reply mid-reload—pause before verifying.
- **`ghostty/`**: `ghostty +validate-config --config-file=ghostty/.config/ghostty/config`.
- **`bash/` & `tmux/`**: `bash -n`, `shfmt -d -i 4`, `shellcheck`.

## Commits

Use `<scope>: <imperative summary>` (package/tool as scope, `chore` for repo-wide maintenance), e.g. `pi: ignore npm node_modules`, `ghostty: restore menu bar on macos`.
