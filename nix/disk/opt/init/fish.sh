set -euo pipefail
command -v fish >/dev/null 2>&1 || exit 0
mkdir -p /root/.config
curl_cmd="curl --connect-timeout 5 --max-time 15 --retry 5 --retry-delay 1 -sSfL"
tide_ver=""
if [ -n "${TIDE_MIRROR:-}" ]; then
  tide_ver=$(git ls-remote --tags --refs "$TIDE_MIRROR" 2>/dev/null | awk -F/ '{print $NF}' | sort -V | tail -n 1 || true)
fi
if [ -z "$tide_ver" ]; then
  tide_ver=$(git ls-remote --tags --refs https://github.com/IlanCosman/tide.git | awk -F/ '{print $NF}' | sort -V | tail -n 1)
fi
fish -c "
  if not test -f ~/.config/fish/functions/fisher.fish
    $curl_cmd https://cdn.jsdelivr.net/gh/jorgebucaran/fisher/functions/fisher.fish | source
  end
  printf '%s\n' jorgebucaran/fisher IlanCosman/tide@$tide_ver > ~/.config/fish/fish_plugins
  fisher update
  tide configure --auto --style=Lean --prompt_colors='True color' --show_time=No --lean_prompt_height='One line' --prompt_connection=Compact --prompt_connection_andor_frame_color=Dark --prompt_spacing=Compact --icons='Few icons' --transient=Yes
  set -U tide_right_prompt_items cmd_duration status nix_shell context time
  set -U tide_time_format '%H:%M'
" || true
