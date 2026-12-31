import verifier from '../soft/anydb/srv-config.sh' with { type: 'text' }
import { sha256Hex } from './hash.js'

const required = [
  'node',
  'obj',
  'pg',
  's3',
  'worker',
  'cron',
  'compact',
  'valkey'
].map((name) => name + '.nt')

// Publish a complete role directory in one rename. Existing service configuration
// and the standalone compactor's node.nt are never overwritten or reloaded.
export const srvConfigScript = (entries) => {
  const files = new Map(entries)
  if (
    entries.length !== required.length ||
    required.some(
      (key) => typeof files.get(key) !== 'string' || !files.get(key).trim()
    )
  )
    throw new Error('Incomplete or duplicate AnyDB role configuration')
  const manifest = required
      .map((key) => sha256Hex(files.get(key)) + '  ' + key)
      .join('\n'),
    version = 'srv-' + sha256Hex(manifest),
    write = required.map(
      (key) =>
        'printf %s ' +
        Buffer.from(files.get(key)).toString('base64') +
        ' | base64 -d > "$tmp/data/' +
        key +
        '"'
    )
  return [
    'set -euo pipefail',
    'umask 077',
    'cd /etc/anydb',
    'exec 9<.',
    'flock -n 9',
    '[[ $(stat -c %U:%G:%a .) == root:anydb:750 ]] || exit 20',
    verifier,
    'current=',
    'if [[ -e srv || -L srv ]]; then current=$(current_srv_config_any); fi',
    'version=' + version,
    'tmp=$(mktemp -d .srv-config.XXXXXXXX)',
    'trap \'rm -rf -- "$tmp"\' EXIT',
    'if [[ ! -e $version && ! -L $version ]]; then',
    '  mkdir "$tmp/data"',
    ...write,
    '  chown root:anydb "$tmp/data" "$tmp/data"/*.nt',
    '  chmod 0750 "$tmp/data"',
    '  chmod 0640 "$tmp/data"/*.nt',
    '  verify_srv_config "$tmp/data" "${version#srv-}"',
    '  mv -T -- "$tmp/data" "$version"',
    'fi',
    'verify_srv_config "$version" "${version#srv-}"',
    'if [[ $current == "$version" ]]; then',
    '  echo unchanged',
    'else',
    '  if [[ -n $current ]]; then',
    '    [[ $(current_srv_config_any) == "$current" ]] || exit 29',
    '  else',
    '    [[ ! -L srv && ! -e srv ]] || exit 30',
    '  fi',
    '  ln -s "$version" "$tmp/link"',
    '  mv -Tf -- "$tmp/link" srv',
    '  echo changed',
    'fi',
    ''
  ].join('\n')
}

export const syncSrvConfig = async (entries, run) => {
  const { stdout } = await run(srvConfigScript(entries))
  const result = stdout.trim()
  if (result === 'unchanged') return []
  if (result !== 'changed')
    throw new Error('AnyDB configuration receipt missing')
  return required.map((name) => 'etc/anydb/srv/' + name)
}

// Compare the installed launcher manifest with the current role file list.
export const srvLauncherCheck = [
  'set -euo pipefail',
  'unit=$(systemctl cat anydbd.service 2>/dev/null) || exit 41',
  'exec_start=$(printf "%s\\n" "$unit" | sed -n "s/^ExecStart=//p" | grep -v "^$" | tail -n 1 || true)',
  '[[ -n $exec_start ]] || exit 42',
  'exec_path=$(printf "%s" "$exec_start" | sed -E "s/^[-+@!:]+//; s/[\\"\']//g; s/[[:space:]].*//")',
  '[[ -f $exec_path && -r $exec_path ]] || exit 43',
  "awk -v expected='" + required.join(' ') + "' '",
  '  BEGIN { ok = 0 }',
  '  /^[[:space:]]*#/ { next }',
  '  {',
  '    line = $0',
  '    gsub(/["\\047]/, "", line)',
  '    gsub(/[[:space:]]+/, " ", line)',
  '    sub(/^ /, "", line)',
  '    sub(/ $/, "", line)',
  '    if (line == "verify_srv_manifest $1 $2 8 " expected) ok = 1',
  '    if (line == "local required=(" expected ")") ok = 1',
  '  }',
  '  END { exit !ok }',
  '\' "$exec_path" || exit 44',
  ''
].join('\n')

// A Nix switch can restart the installed binary before disk sync runs.
// Require a definite unit state, then probe as the account used by ExecStart.
export const srvSwitchCheck = [
  'set -euo pipefail',
  'state=$(systemctl show --property=LoadState,ActiveState anydbd.service | LC_ALL=C sort) || exit 31',
  'case "$state" in',
  "  $'ActiveState=inactive\\nLoadState=not-found'|$'ActiveState=inactive\\nLoadState=loaded') ;;",
  "  $'ActiveState=active\\nLoadState=loaded')",
  "    runuser -u anydb -g anydb -- env -i PATH=/run/current-system/sw/bin:/opt/bin bash -s <<'ANYDB_CHECK'",
  'set -euo pipefail',
  verifier,
  'cd /etc/anydb',
  '[[ $(stat -c %U:%G:%a .) == root:anydb:750 ]] || exit 20',
  'current_srv_config >/dev/null || { echo "Stage and verify AnyDB role files before switching" >&2; exit 32; }',
  '[[ -f /opt/bin/anydbd && -x /opt/bin/anydbd ]] || exit 33',
  'timeout -k 2s 10s /opt/bin/anydbd --help </dev/null 2>/dev/null | awk \'$1 == "--conf-dir" && $2 ~ /^<[^>]+>$/ { ok=1 } END { exit !ok }\' || { echo "Installed AnyDB must support --conf-dir before switching" >&2; exit 34; }',
  'ANYDB_CHECK',
  '    ;;',
  '  *) echo "Cannot confirm AnyDB service state before switching" >&2; exit 35 ;;',
  'esac',
  ''
].join('\n')
