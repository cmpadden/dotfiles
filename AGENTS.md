# Contributor Guide

## Repository structure

This is a GNU Stow-managed dotfiles repository. Each top-level configuration directory is a Stow package: its contents mirror their destination paths under `$HOME`. Directories prefixed with `_` are archives, not active Stow packages. Preserve that layout when adding or moving configuration.

Stow links `$HOME` to the main checkout (`~/src/dotfiles`), not to `wt` worktrees. Live reloads (`hs -c`, `tmux source-file`, Pi `/reload`) reflect the main checkout; verify worktree changes with unit tests or explicit config paths.

Expect pre-existing local modifications in the main checkout. Never revert, reformat, or stage unrelated dirty files—always stage explicitly by path.

## Generated and runtime state

Do not commit generated or machine-specific state. This includes credentials, session history, caches, and installed dependencies such as `node_modules`. Add new runtime paths to `.gitignore`; retain declarative configuration and dependency manifests needed to reproduce the setup.

## Validation and formatting

Pre-commit owns repository validation and formatting checks (YAML, whitespace, EOF, `gitleaks`, StyLua, Ghostty config, `bash -n`, `shfmt`, and `shellcheck`).

Do not run repo-wide `make lint` or `make format` after every intermediate prototype tweak. Run targeted checks while iterating, then validate once before committing or opening a PR:

```sh
make lint FILES="<touched files>"  # scoped pre-commit checks
make lint                          # pre-commit run --all-files (clean tree)
```

When unrelated files are dirty, format only the files you touched (`shfmt -w -i 4 <files>`, `stylua --config-path .stylua.toml <files>`, `uvx ruff format <files>`) rather than running repo-wide `make format`.

Before committing, audit the staged diff for credentials, tokens, private URLs, machine-specific state, and other sensitive information. Do not rely solely on automated secret detection.

## Package-specific verification and inspection

- **`pi/`**: Active extensions, packages, and themes live under `pi/.pi/agent/{extensions,packages,themes}` and are configured in `pi/.pi/agent/settings.json`. Run tests with `node --test <file>` (Node strips TS types directly) or run `npm test` / `npm run typecheck` inside the specific extension or package directory—not the repo root. When editing an existing extension, read that extension and its tests first and only pull in Pi docs sections needed for the API you are changing. When searching `pi/.pi/agent/install/`, pass `--max-columns 200 --max-columns-preview -g '!*.map'` (or `rg -l` followed by ranged `read`) to avoid dumping bundled JS into context.
- **`hammerspoon/`**: Build native Swift helpers and run the suite via `hammerspoon/.hammerspoon/Makefile`. When Hammerspoon IPC is unavailable (`hs -c` exits 69), run pure Lua tests with `luajit` (`hs={configdir="hammerspoon/.hammerspoon"}`). `hs -c 'hs.reload()'` drops its IPC reply mid-reload; verify after a brief pause rather than treating the invalidated message port as a crash.
- **`ghostty/`**: Validate with `ghostty +validate-config --config-file=ghostty/.config/ghostty/config`.
- **`bash/` and `tmux/`**: Check shell files with `bash -n`, `shfmt -d -i 4`, and `shellcheck`.

## Commits

Prefer commit subjects in the form `<scope>: <imperative summary>`. Use the affected tool or package as the scope for its configuration changes. Use `chore` for repository-level maintenance, such as contributor guidance, CI, or repository metadata. For example:

```text
pi: ignore npm node_modules
ghostty: restore menu bar on macos
chore: add contributor guide
```
