#!/usr/bin/env bash
# Run from any directory: bash tmux/.config/tmux/tests/pi-sessions.sh
set -euo pipefail

script=$(dirname "$0")/../scripts/pi-sessions.sh
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/sessions/worktree" "$tmp/sessions/not-a-file.jsonl"
export PATH="$tmp/bin:$PATH" TEST_DIR="$tmp" PI_CODING_AGENT_SESSION_DIR="$tmp/sessions"
newest=$tmp/sessions/worktree/session\ with\ spaces.jsonl

cat >"$newest" <<'JSONL'
{"type":"session","id":"01234567-abcd-1234-abcd-456789012345","cwd":"/work/a/deeply/nested/worktree","timestamp":"2025-01-01T12:00:00.000Z"}
{"type":"session_info","name":"Old name"}
{"type":"session_info","name":"   "}
{"type":"message","timestamp":"2025-01-08T13:45:00.000Z","message":{"role":"user","content":[{"type":"image","data":"ignored"},{"type":"text","text":"First\tprompt"}]}}
{"type":"message","timestamp":"2025-01-09T14:45:00.000Z","message":{"role":"assistant","content":[]}}
{"type":"message","timestamp":"2025-01-10T14:45:00.000Z","message":{"role":"toolResult","content":"ignored"}}
{unfinished
JSONL
cat >"$tmp/sessions/older.jsonl" <<'JSONL'
{"type":"session","id":"older","cwd":"/work/short","timestamp":"2025-01-05T12:00:00.000Z"}
{"type":"session_info","name":" Named session "}
JSONL
printf '%s\n' '{"type":"message","message":{"role":"user"}}' >"$tmp/sessions/invalid.jsonl"

cat >"$tmp/bin/tmux" <<'SH'
#!/usr/bin/env bash
case $1 in
    display-message)
        if [[ $2 == -p ]]; then printf '92\n'; else printf '%s\n' "$*" >>"$TEST_DIR/notices"; fi ;;
    new-window)
        printf '%s\0' "$@" >"$TEST_DIR/launch"; printf '%%42\n' ;;
    switch-client)
        printf '%s\n' "$*" >"$TEST_DIR/switch" ;;
    *) exit 2 ;;
esac
SH
cat >"$tmp/bin/fzf" <<'SH'
#!/usr/bin/env bash
case " $* " in
    *" --accept-nth={1} "*) ;;
    *) exit 2 ;;
esac
if [[ ${CANCEL:-0} == 1 ]]; then exit 130; fi
tee "$TEST_DIR/rows" | awk -F '\t' 'NR == 1 { print $1 }'
SH
printf '#!/bin/sh\nexit 0\n' >"$tmp/bin/pi"
chmod +x "$tmp/bin/"*

session=\$7
bash "$script" /dev/test "$session"
[[ $(wc -l <"$tmp/rows") -eq 2 ]]
first=$(head -n 1 "$tmp/rows")
[[ $first == *'2025-01-09 14:45'*'…nested/worktree'*'01234567-ab…'*'First prompt'* ]]
[[ $first == *$'\t/work/a/deeply/nested/worktree\t01234567-abcd-1234-abcd-456789012345\tFirst prompt' ]]
grep -q 'Named session' "$tmp/rows"
printf '%s\0' new-window -dP -F '#{pane_id}' -t "$session:" -n pi -- pi --session "$newest" | cmp - "$tmp/launch"
grep -Fxq 'switch-client -c /dev/test -t %42' "$tmp/switch"

rm "$tmp/launch"
CANCEL=1 bash "$script" /dev/test "$session"
[[ ! -e $tmp/launch ]]

PI_CODING_AGENT_SESSION_DIR="$tmp/missing" bash "$script" /dev/test "$session"
grep -q 'No saved Pi sessions found' "$tmp/notices"
printf 'Pi session picker tests passed\n'
