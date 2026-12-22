#!/usr/bin/env bash
set -euo pipefail

DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)

exec bun "$DIR/../deploy.js" anydb/srv \
  --unit anydbd \
  --bin anydbd \
  --user anydb \
  --pkg anydb_srv \
  "$@"
