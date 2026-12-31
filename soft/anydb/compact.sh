#!/usr/bin/env bash
set -euo pipefail

DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)

exec bun "$DIR/../deploy.js" anydb/compact \
  --unit anydb-compactd \
  --bin anydb-compactd \
  --user anydb \
  --pkg anydb_compact \
  --features role-compact \
  "$@"
