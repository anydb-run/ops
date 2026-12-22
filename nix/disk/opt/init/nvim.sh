set -euo pipefail
command -v nvim >/dev/null 2>&1 || exit 0
nvim_repo="${NVIM_REPO:-}"
nvim_branch="${NVIM_BRANCH:-main}"
[ -n "$nvim_repo" ] || exit 0
nvim_cfg=/opt/nvim/config
mkdir -p /opt/nvim /root/.config
if [ -d "$nvim_cfg/.git" ]; then
  git -C "$nvim_cfg" remote set-url origin "$nvim_repo"
  git -C "$nvim_cfg" fetch --depth=1 origin "$nvim_branch" && git -C "$nvim_cfg" reset --hard "origin/$nvim_branch" && git -C "$nvim_cfg" clean -fd || true
else
  rm -rf "$nvim_cfg"
  git clone -b "$nvim_branch" --depth=1 "$nvim_repo" "$nvim_cfg" || true
fi
if [ -d "$nvim_cfg" ]; then
  ln -sfn "$nvim_cfg" /root/.config/nvim
  nvim --headless "+Lazy! sync" +qa || true
fi
