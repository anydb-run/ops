set -euo pipefail
bin_dir=/root/.local/bin
bin_path="$bin_dir/agy"

case "$(uname -m)" in
  x86_64 | amd64) platform=linux_amd64 ;;
  aarch64 | arm64) platform=linux_arm64 ;;
  *)
    echo "Unsupported architecture for agy: $(uname -m)" >&2
    exit 1
    ;;
esac

manifest_url="https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${platform}.json"
if ! manifest=$(curl --connect-timeout 5 --max-time 30 --retry 5 --retry-delay 1 -fsSL "$manifest_url"); then
  if [ -x "$bin_path" ]; then
    echo "Warning: failed to fetch agy manifest, keeping installed binary" >&2
    exit 0
  fi
  echo "Failed to fetch agy manifest: $manifest_url" >&2
  exit 1
fi

version=$(printf '%s' "$manifest" | jq -r '.version // empty')
url=$(printf '%s' "$manifest" | jq -r '.url // empty')
sha512=$(printf '%s' "$manifest" | jq -r '.sha512 // empty')
if [ -z "$version" ] || [ -z "$url" ] || [ -z "$sha512" ]; then
  echo "Invalid agy manifest: $manifest_url" >&2
  exit 1
fi

current=""
if [ -x "$bin_path" ]; then
  current=$("$bin_path" --version 2>/dev/null || true)
fi
if [ "$current" = "$version" ]; then
  echo "agy $version already installed"
  exit 0
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl --connect-timeout 5 --max-time 600 --retry 5 --retry-delay 2 -fsSL -o "$tmp/agy.tar.gz" "$url"
printf '%s  %s\n' "$sha512" "$tmp/agy.tar.gz" | sha512sum -c -
tar -xzf "$tmp/agy.tar.gz" -C "$tmp" antigravity
install -d -m 0755 "$bin_dir"
install -m 0755 "$tmp/antigravity" "$bin_path.tmp"
mv -f "$bin_path.tmp" "$bin_path"
echo "Installed agy $version at $bin_path"
