import { hostsMerge, sshConfigMerge } from 'lib/net/sshMesh.js'
import { b64, cmdRun } from './cmd.js'
import { OS_WIN, osAdapterLoad, osFamilyDetect } from './os.js'

const PROBE_SH = [
    'set -euo pipefail',
    'sha256_of() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk \'{print $1}\'; else shasum -a 256 "$1" | awk \'{print $1}\'; fi; }',
    'OS=$(uname -s)',
    'WHO=$(whoami)',
    'printf "__OS=%s\\n__WHO=%s\\n__HOME=%s\\n" "$OS" "$WHO" "$HOME"',
    'if [ -f "$HOME/.ssh/id_ed25519" ]; then printf "__KEY_SHA=%s\\n" "$(sha256_of "$HOME/.ssh/id_ed25519")"; else echo "__KEY_SHA=missing"; fi',
    'if [ -f "$HOME/.ssh/id_ed25519.pub" ]; then printf "__PUB_SHA=%s\\n" "$(sha256_of "$HOME/.ssh/id_ed25519.pub")"; else echo "__PUB_SHA=missing"; fi',
    'if [ -f "$HOME/.ssh/mesh.conf" ]; then printf "__MESH_SHA=%s\\n" "$(sha256_of "$HOME/.ssh/mesh.conf")"; else echo "__MESH_SHA=missing"; fi',
    'if [ -f "$HOME/.ssh/authorized_keys" ]; then',
    '  printf "__AUTH_B64=%s\\n" "$(base64 < "$HOME/.ssh/authorized_keys" | tr -d \'\\r\\n\')"',
    'else',
    '  echo "__AUTH_B64="',
    'fi',
    'if [ -L /etc/hosts ]; then echo "__HOSTS_SYMLINK=1"; else echo "__HOSTS_SYMLINK=0"; fi',
    'if [ -f /c/Windows/System32/drivers/etc/hosts ]; then',
    '  echo "__HOSTS_EXIST=1"',
    '  printf "__HOSTS_B64=%s\\n" "$(base64 < /c/Windows/System32/drivers/etc/hosts | tr -d \'\\r\\n\')"',
    'elif [ -L /etc/hosts ]; then',
    '  echo "__HOSTS_EXIST=0"',
    '  echo "__HOSTS_B64="',
    'elif [ -f /etc/hosts ]; then',
    '  echo "__HOSTS_EXIST=1"',
    '  printf "__HOSTS_B64=%s\\n" "$(base64 < /etc/hosts | tr -d \'\\r\\n\')"',
    'else',
    '  echo "__HOSTS_EXIST=0"',
    '  echo "__HOSTS_B64="',
    'fi',
    'if [ -f "$HOME/.ssh/config" ]; then',
    '  printf "__CFG_B64=%s\\n" "$(base64 < "$HOME/.ssh/config" | tr -d \'\\r\\n\')"',
    'else',
    '  echo "__CFG_B64="',
    'fi'
  ].join('\n'),
  BUNDLE_KEY_BUF = 0,
  BUNDLE_KEY_SHA = 1,
  BUNDLE_PUB_TEXT = 2,
  BUNDLE_PUB_SHA = 3,
  BUNDLE_MESH_CONF = 4,
  BUNDLE_MESH_SHA = 5,
  BUNDLE_MESH_LI = 6,
  BUNDLE_ALIAS_SET = 7

export const probeNode = async (target) => {
    const res = await cmdRun(target, PROBE_SH)
    if (res.exitCode !== 0) return null
    const info = new Map()
    for (const line of res.stdout.split(/\r?\n/)) {
      const eq = line.indexOf('=')
      if (line.startsWith('__') && eq > 2) {
        info.set(line.slice(2, eq), line.slice(eq + 1))
      }
    }
    return info.get('OS') ? info : null
  },
  nodeSync = async (target, info, bundle, opt_li) => {
    const [dry_run, sync_hosts, sync_key] = opt_li,
      is_local = target === 'local',
      os_family = osFamilyDetect(
        info.get('OS') || '',
        info.get('HOSTS_SYMLINK') === '1'
      ),
      adapter = await osAdapterLoad(os_family),
      cur_auth = info.get('AUTH_B64')
        ? Buffer.from(info.get('AUTH_B64'), 'base64').toString('utf8')
        : '',
      pub_line = bundle[BUNDLE_PUB_TEXT].trim(),
      auth_changed = !cur_auth.split(/\r?\n/).includes(pub_line),
      need_auth = os_family === OS_WIN || auth_changed,
      cur_cfg = info.get('CFG_B64')
        ? Buffer.from(info.get('CFG_B64'), 'base64').toString('utf8')
        : '',
      next_cfg = is_local
        ? cur_cfg
        : sshConfigMerge(cur_cfg, bundle[BUNDLE_ALIAS_SET]),
      cfg_changed = !is_local && next_cfg !== cur_cfg,
      mesh_changed =
        !is_local && info.get('MESH_SHA') !== bundle[BUNDLE_MESH_SHA],
      key_changed =
        !is_local &&
        sync_key &&
        (info.get('KEY_SHA') !== bundle[BUNDLE_KEY_SHA] ||
          info.get('PUB_SHA') !== bundle[BUNDLE_PUB_SHA]),
      can_hosts =
        Boolean(adapter.OS_HOSTS_PATH) && info.get('HOSTS_EXIST') === '1',
      cur_hosts = info.get('HOSTS_B64')
        ? Buffer.from(info.get('HOSTS_B64'), 'base64').toString('utf8')
        : '',
      next_hosts =
        sync_hosts && can_hosts
          ? hostsMerge(cur_hosts, bundle[BUNDLE_MESH_LI])
          : cur_hosts,
      hosts_changed = sync_hosts && can_hosts && next_hosts !== cur_hosts,
      hosts_status = !sync_hosts
        ? 'skip'
        : adapter.OS_HOSTS_SKIP
          ? adapter.OS_HOSTS_SKIP
          : !can_hosts
            ? 'none'
            : hosts_changed
              ? 'update'
              : 'ok',
      status_li = [
        ...(is_local ? ['auth=' + (auth_changed ? 'update' : 'ok')] : []),
        'key=' +
          (is_local
            ? 'skip(local)'
            : !sync_key
              ? 'skip'
              : key_changed
                ? 'update'
                : 'ok'),
        'mesh=' + (is_local ? 'skip(local)' : mesh_changed ? 'update' : 'ok'),
        'cfg=' + (is_local ? 'skip(local)' : cfg_changed ? 'update' : 'ok'),
        'hosts=' + hosts_status
      ]

    if (dry_run) return status_li

    const pub_b64 = b64(pub_line + '\n'),
      sh_li = ['set -euo pipefail']

    if (need_auth || key_changed || mesh_changed || cfg_changed) {
      sh_li.push(...adapter.sshDirSh())
    }
    if (need_auth) {
      sh_li.push(...adapter.authKeySh(pub_b64))
    }
    if (key_changed) {
      sh_li.push(...adapter.keyWriteSh(b64(bundle[BUNDLE_KEY_BUF]), pub_b64))
    }
    if (mesh_changed) {
      sh_li.push(
        ...adapter.fileWriteSh(
          '$HOME/.ssh/mesh.conf',
          b64(bundle[BUNDLE_MESH_CONF]),
          '600'
        )
      )
    }
    if (cfg_changed) {
      sh_li.push(
        ...adapter.fileWriteSh('$HOME/.ssh/config', b64(next_cfg), '600')
      )
    }
    if (hosts_changed) {
      sh_li.push(...adapter.hostsWriteSh(b64(next_hosts)))
    }
    if (sh_li.length === 1) return status_li

    const res = await cmdRun(target, sh_li.join('\n'))
    if (res.exitCode !== 0) {
      throw new Error(
        (is_local ? 'local' : 'remote') +
          ' apply failed (exit ' +
          res.exitCode +
          '): ' +
          (res.stderr || res.stdout).trim()
      )
    }
    return status_li
  }
