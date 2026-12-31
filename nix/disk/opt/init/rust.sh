set -euo pipefail
command -v rustup >/dev/null 2>&1 || exit 0
mode="${1:-init}"
mkdir -p /opt/rust /tmp/rust/target /tmp/rust/kache
if [ "$mode" = "--upgrade" ]; then
  rustup update nightly || true
else
  rustup toolchain install nightly --profile minimal
  rustup default nightly
  rustup component add clippy rustfmt || true
fi
