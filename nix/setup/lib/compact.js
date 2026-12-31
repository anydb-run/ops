// A marker from an earlier boot cannot attest to this installation.
export const COMPACT_SH = `set -euo pipefail
marker=/var/lib/disk-compact.done
previous=
if [[ -e "$marker" ]]; then previous=$(cat "$marker"); fi
systemctl start disk-compact.service
result=$(systemctl show -p Result --value disk-compact.service)
current=$(cat "$marker")
if [[ "$result" != success || ! "$current" =~ ^[0-9a-f]{32}$ || "$current" == "$previous" ]]; then
  echo "No fresh disk-compact completion record" >&2
  exit 1
fi
echo "compact_invocation=$current"`
