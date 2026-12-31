set -euo pipefail
command -v mise >/dev/null 2>&1 || exit 0
mode="${1:-init}"
mkdir -p /opt/mise /var/cache/mise
if [ "$mode" = "--upgrade" ]; then
  mise upgrade -y || true
else
  mise install -y
fi
