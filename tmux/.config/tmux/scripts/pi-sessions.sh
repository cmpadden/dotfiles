#!/usr/bin/env bash
# tmux entry point: pi-sessions.sh CLIENT SESSION. Session parsing and the
# fzf row format live in pi-sessions.jq; this script owns the UI and launch.

if (($# != 2)); then
    printf 'Usage: %s TMUX_CLIENT TMUX_SESSION\n' "$0" >&2
    exit 2
fi
client=$1
session=$2
notice() { tmux display-message -c "$client" "$1"; }
fail() {
    notice "$1"
    exit 1
}

for tool in pi fzf jq; do
    command -v "$tool" >/dev/null || fail "Pi picker requires $tool"
done

agent=${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}
root=${PI_CODING_AGENT_SESSION_DIR:-$(jq -r '.sessionDir | strings' "$agent/settings.json" 2>/dev/null)}
root=${root:-$agent/sessions}
root=${root/#\~\//$HOME/}
[[ $root = /* ]] || root="$PWD/$root"

shopt -s nullglob
files=()
for file in "$root"/*.jsonl "$root"/*/*.jsonl; do
    [[ -f $file && -r $file ]] && files+=("$file")
done
if ((${#files[@]} == 0)); then
    notice 'No saved Pi sessions found'
    exit 0
fi

client_width=$(tmux display-message -p -c "$client" '#{client_width}')
[[ $client_width =~ ^[1-9][0-9]*$ ]] || client_width=120
popup_percent=90
popup_width=$((client_width * popup_percent / 100))
project_width=$((popup_width / 5))
((project_width >= 12)) || project_width=12
((project_width <= 32)) || project_width=32
id_width=36
((popup_width >= 105)) || id_width=12

rows=$(jq -Rnr --arg home "$HOME/" --argjson project_width "$project_width" --argjson id_width "$id_width" \
    -f "$(dirname "$0")/pi-sessions.jq" "${files[@]}") || fail 'Could not index Pi sessions'
if [[ -z $rows ]]; then
    notice 'No saved Pi sessions found'
    exit 0
fi

columns=$(printf '%-16s  %-*s  %-*s  %s' 'LAST MESSAGE UTC' "$project_width" PROJECT "$id_width" 'SESSION ID' TITLE)
if token=$(printf '%s\n' "$rows" | fzf --tmux="center,${popup_percent}%,75%" --no-multi --no-hscroll --ellipsis='…' \
    --delimiter='\t' --with-nth='{2}' --accept-nth='{1}' --prompt='Pi sessions> ' \
    --header=$'Enter: resume · Ctrl-/: details\n'"$columns" \
    --preview='printf "%s\n" {3} {4} "" {5}' --preview-window='down,30%,wrap,hidden' \
    --bind='ctrl-/:toggle-preview'); then
    path=$(jq -rn --arg token "$token" '$token | @base64d') || fail 'Invalid Pi picker selection'
else
    case $? in
    1 | 130) exit 0 ;; # No match or cancelled.
    *) fail 'Could not open Pi picker' ;;
    esac
fi

[[ -f $path ]] || fail 'Pi session file no longer exists'
pane=$(tmux new-window -dP -F '#{pane_id}' -t "$session:" -n pi -- pi --session "$path") || fail 'Could not resume Pi session'
tmux switch-client -c "$client" -t "$pane"
