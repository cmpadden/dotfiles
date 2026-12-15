#!/bin/sh

theme=$(tmux display-message -p '#{client_theme}' 2>/dev/null)
if [ "$theme" = "light" ]; then
    fzf_colors="light,bg:-1,bg+:#ccd0da,fg:#4c4f69,fg+:#4c4f69,hl:#1e66f5,hl+:#1e66f5,prompt:#1e66f5,pointer:#1e66f5,gutter:-1,separator:#ccd0da"
else
    fzf_colors="dark,bg:-1,bg+:#3a3a46,fg:#f8f8f2,fg+:#f8f8f2,hl:#a4ffff,hl+:#a4ffff,prompt:#a4ffff,pointer:#a4ffff,gutter:-1,separator:#444444"
fi

selection=$(
    tmux list-panes -a -F '#{session_id}	#{window_id}	#{pane_id}	#{session_name}:#{window_index}	#{window_flags}	#{window_name}	#{pane_index}	#{pane_current_command}	#{pane_current_path}' |
        awk -F '\t' '{
    window = $1 SUBSEP $2
    if (window != previous_window) {
        printf "%s\t%s\t\t%s %s %s\n", $1, $2, $4, $5, $6
        previous_window = window
    }
    printf "%s\t%s\t%s\t    %-12s %-12s %-12s %s\n", $1, $2, $3, $4 "." $7, $6, $8, $9
  }' |
        fzf --tmux=center,40%,30% --color="$fzf_colors" --delimiter='\t' --with-nth=4 --info=hidden --prompt='> '
) || exit 0

[ -n "$selection" ] || exit 0

session_id=$(printf '%s\n' "$selection" | cut -f1)
window_id=$(printf '%s\n' "$selection" | cut -f2)
pane_id=$(printf '%s\n' "$selection" | cut -f3)

tmux switch-client -t "$session_id"
tmux select-window -t "$window_id"
if [ -n "$pane_id" ]; then
    tmux select-pane -t "$pane_id"
fi
