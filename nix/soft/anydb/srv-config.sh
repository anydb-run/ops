# The launcher and the publisher check the same fixed, ordered manifest.
verify_srv_manifest() (
  set -euo pipefail
  local target=$1 digest=$2 count=$3
  shift 3
  local manifest file
  [[ -d "$target" && ! -L "$target" ]] || exit 21
  cd "$target" || exit 21
  shopt -s nullglob dotglob
  local files=(*)
  [[ ${#files[@]} == "$count" && $(stat -c %U:%G:%a .) == root:anydb:750 ]] || exit 22
  local required=("$@")
  for file in "${required[@]}"; do
    [[ -f $file && ! -L $file && -r $file ]] || exit 23
    [[ $(stat -c %U:%G:%a "$file") == root:anydb:640 ]] || exit 24
  done
  manifest=$(sha256sum "${required[@]}")
  [[ $(printf %s "$manifest" | sha256sum | cut -d' ' -f1) == "$digest" ]] || exit 25
)

verify_srv_config() (
  verify_srv_manifest "$1" "$2" 8 node.nt obj.nt pg.nt s3.nt worker.nt cron.nt compact.nt valkey.nt
)

# The publisher reads the previous seven-role manifest while upgrading it.
verify_srv_config_legacy() (
  verify_srv_manifest "$1" "$2" 7 node.nt obj.nt pg.nt s3.nt worker.nt cron.nt compact.nt
)

current_srv_config_verify() {
  local verifier=$1 version
  version=$(readlink srv) || return 26
  [[ $version =~ ^srv-[a-f0-9]{64}$ ]] || return 27
  "$verifier" "$version" "${version#srv-}" || return 28
  printf %s "$version"
}

current_srv_config() {
  current_srv_config_verify verify_srv_config
}

current_srv_config_legacy() {
  current_srv_config_verify verify_srv_config_legacy
}

current_srv_config_any() {
  current_srv_config || current_srv_config_legacy
}
