import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import CONF_HOST_LI, { ANYDB_NET } from 'conf/HOST.js'
import CONF_ET from 'conf/net/easytier.js'
import { HOST_NAME } from 'lib/host/flat.js'
import { NVIM_BRANCH, NVIM_GIT, TIDE_MIRROR_GIT } from 'conf/os/REPO.js'
import { etNodeByName, etNodeLi, etTomlBuild } from 'lib/net/easytier.js'
import $ from 'lib/zx.js'
import {
  anydbCompactNtBuild,
  anydbNodeNtBuild,
  anydbPeersEnvBuild,
  anydbSrvNtBuild
} from './anydb.js'
import { VPS_RAW_LV_CNT, VPS_SOFT, vpsConfMapLoad } from './gen.js'
import { sha256Hex } from './hash.js'
import { DIR_CONF_DISK, DIR_DISK, SSH_KEY, SSH_PUB } from './path.js'
import { keyEnsure, scpPut, sshBash, sshHostBracket, sshOptLi } from './ssh.js'

const shellQuote = (val) => "'" + val.replaceAll("'", "'\\''") + "'",
  remoteFileSync = async (
    ip,
    port,
    remote_path,
    content,
    mode = '644',
    post_sh = '',
    unit = ''
  ) => {
    const sha = sha256Hex(content),
      quoted = shellQuote(remote_path),
      cur_sha = (
        await sshBash(
          ip,
          'test -f ' +
            quoted +
            ' && sha256sum ' +
            quoted +
            " | awk '{print $1}' || true",
          port
        )
      ).stdout.trim()
    if (cur_sha === sha) {
      if (unit) {
        await sshBash(
          ip,
          'if systemctl is-failed --quiet ' +
            unit +
            '; then systemctl restart ' +
            unit +
            '; fi',
          port
        )
      }
      return false
    }
    const dir = shellQuote(dirname(remote_path)),
      tmp = shellQuote(remote_path + '.tmp'),
      b64 = Buffer.from(content).toString('base64'),
      line_li = [
        'set -euo pipefail',
        'umask 077',
        'mkdir -p ' + dir,
        "printf '%s' " + b64 + ' | base64 -d > ' + tmp,
        'chmod ' + mode + ' ' + tmp,
        'mv -f ' + tmp + ' ' + quoted
      ]
    if (post_sh) line_li.push(post_sh)
    if (unit) {
      line_li.push(
        'if systemctl list-unit-files ' +
          unit +
          ' >/dev/null 2>&1; then systemctl restart ' +
          unit +
          '; fi'
      )
    }
    await sshBash(ip, line_li.join('\n'), port)
    return true
  },
  toolchainEnvBuild = () =>
    [
      'NVIM_REPO=' + shellQuote(NVIM_GIT),
      'NVIM_BRANCH=' + shellQuote(NVIM_BRANCH),
      'TIDE_MIRROR=' + shellQuote(TIDE_MIRROR_GIT)
    ].join('\n') + '\n',
  toolchainEnvSync = (ip, port) =>
    remoteFileSync(ip, port, '/etc/ops/toolchain.env', toolchainEnvBuild()),
  rsyncDir = async (src_dir, ip, port, remote_path = '/', del = false) => {
    if (!existsSync(src_dir)) return []
    await keyEnsure()
    const rsh = 'ssh -p ' + port + ' ' + sshOptLi().join(' '),
      src = src_dir.endsWith('/') ? src_dir : src_dir + '/',
      flag_li = ['-rlptD', '--checksum', '--itemize-changes']
    if (del) flag_li.push('--delete')
    const out = (
      await $`rsync ${flag_li} -e ${rsh} ${src} ${'root@' + sshHostBracket(ip) + ':' + remote_path}`
    ).stdout.trim()
    return out ? out.split('\n').filter(Boolean) : []
  },
  sshKeySync = async (ip, port) => {
    const [key_buf, pub_buf] = await Promise.all([
        readFile(SSH_KEY),
        readFile(SSH_PUB)
      ]),
      local_key_sha = sha256Hex(key_buf),
      local_pub_sha = sha256Hex(pub_buf),
      check_sh = [
        "if [ -f /root/.ssh/id_ed25519 ]; then sha256sum /root/.ssh/id_ed25519 | awk '{print $1}'; else echo missing; fi",
        "if [ -f /root/.ssh/id_ed25519.pub ]; then sha256sum /root/.ssh/id_ed25519.pub | awk '{print $1}'; else echo missing; fi"
      ].join('\n'),
      [remote_key_sha = 'missing', remote_pub_sha = 'missing'] = (
        await sshBash(ip, check_sh, port)
      ).stdout
        .trim()
        .split('\n'),
      need_key = remote_key_sha !== local_key_sha,
      need_pub = remote_pub_sha !== local_pub_sha
    if (!need_key && !need_pub) return []
    await sshBash(ip, 'mkdir -p /root/.ssh && chmod 700 /root/.ssh', port)
    const synced_li = []
    if (need_key) {
      await scpPut(SSH_KEY, ip, '/root/.ssh/id_ed25519', port)
      synced_li.push('root/.ssh/id_ed25519')
    }
    if (need_pub) {
      await scpPut(SSH_PUB, ip, '/root/.ssh/id_ed25519.pub', port)
      synced_li.push('root/.ssh/id_ed25519.pub')
    }
    await sshBash(
      ip,
      'chmod 600 /root/.ssh/id_ed25519 && chmod 644 /root/.ssh/id_ed25519.pub',
      port
    )
    return synced_li
  },
  etConfSync = async (ip, port, host_name) => {
    if (!host_name) return false
    const node_li = etNodeLi(CONF_ET),
      node = etNodeByName(host_name, node_li)
    if (!node) return false
    return remoteFileSync(
      ip,
      port,
      '/etc/easytier/config.toml',
      etTomlBuild(node, node_li, CONF_ET),
      '600',
      '',
      'easytier.service'
    )
  },
  anydbConfSync = async (ip, port, host_name) => {
    if (!host_name) return []
    const conf_map = await vpsConfMapLoad(),
      soft_map = new Map()
    for (const h of CONF_HOST_LI) {
      const resolved = conf_map.get(h[HOST_NAME])
      soft_map.set(h[HOST_NAME], resolved ? resolved[VPS_SOFT] : [])
    }
    const self_soft_li = soft_map.get(host_name) || [],
      has_compact = self_soft_li.includes('anydb/compact'),
      has_srv = self_soft_li.includes('anydb/srv')
    if (!has_compact && !has_srv) return []
    const synced_li = [],
      cluster_li = CONF_HOST_LI.filter((h) => {
        const s = soft_map.get(h[HOST_NAME]) || []
        return s.includes('anydb/compact') || s.includes('anydb/srv')
      }),
      srv_li = CONF_HOST_LI.filter((h) =>
        (soft_map.get(h[HOST_NAME]) || []).includes('anydb/srv')
      )
    if (
      await remoteFileSync(
        ip,
        port,
        '/etc/anydb/peers.env',
        anydbPeersEnvBuild(cluster_li, ANYDB_NET),
        '600',
        '',
        'anydb-peers-fw.service'
      )
    ) {
      synced_li.push('etc/anydb/peers.env')
    }
    if (has_compact && srv_li.length > 0) {
      const self_host = CONF_HOST_LI.find((h) => h[HOST_NAME] === host_name)
      if (self_host) {
        const chown_anydb = (path) =>
          'if getent group anydb >/dev/null 2>&1; then chown root:anydb ' +
          path +
          '; fi'
        if (
          await remoteFileSync(
            ip,
            port,
            '/etc/anydb/node.nt',
            anydbNodeNtBuild(self_host, srv_li, ANYDB_NET),
            '640',
            chown_anydb('/etc/anydb/node.nt'),
            'anydb-compactd.service'
          )
        ) {
          synced_li.push('etc/anydb/node.nt')
        }
        if (
          await remoteFileSync(
            ip,
            port,
            '/etc/anydb/compact.nt',
            anydbCompactNtBuild(self_host, srv_li, ANYDB_NET),
            '640',
            chown_anydb('/etc/anydb/compact.nt'),
            'anydb-compactd.service'
          )
        ) {
          synced_li.push('etc/anydb/compact.nt')
        }
      }
    }
    if (has_srv && srv_li.length > 0) {
      const self_host = CONF_HOST_LI.find((h) => h[HOST_NAME] === host_name),
        raw_lv_cnt = conf_map.get(host_name)?.[VPS_RAW_LV_CNT] || 2,
        has_dedicated_compact = CONF_HOST_LI.some((h) =>
          (soft_map.get(h[HOST_NAME]) || []).includes('anydb/compact')
        )
      if (
        self_host &&
        (await remoteFileSync(
          ip,
          port,
          '/etc/anydb/srv.nt',
          anydbSrvNtBuild(self_host, srv_li, ANYDB_NET, raw_lv_cnt, {
            has_dedicated_compact
          }),
          '640',
          'if getent group anydb >/dev/null 2>&1; then chown root:anydb /etc/anydb/srv.nt; fi'
        ))
      ) {
        synced_li.push('etc/anydb/srv.nt')
      }
    }
    return synced_li
  }

export const SYNC_MISE_CHANGED = 0,
  SYNC_CHANGED_LI = 1,
  diskSync = async (ip, port = 22, host_name = '') => {
    const changed_li = [
      ...(await rsyncDir(DIR_DISK, ip, port)),
      ...(await rsyncDir(DIR_CONF_DISK, ip, port)),
      ...(await rsyncDir(
        join(DIR_DISK, 'opt/init'),
        ip,
        port,
        '/opt/init/',
        true
      )),
      ...(await rsyncDir(
        join(DIR_CONF_DISK, 'opt/init.local'),
        ip,
        port,
        '/opt/init.local/',
        true
      )),
      ...(await sshKeySync(ip, port))
    ]

    await sshBash(
      ip,
      [
        'if [ -d /root/.config/jcode ]; then chmod 600 /root/.config/jcode/*.env 2>/dev/null || true; fi',
        'chmod 600 /root/.tinyfish/config.json 2>/dev/null || true',
        'if [ -d /root/.jcode/bin ]; then chmod 755 /root/.jcode/bin/*.sh 2>/dev/null || true; fi'
      ].join('\n'),
      port
    )

    if (await etConfSync(ip, port, host_name)) {
      changed_li.push('etc/easytier/config.toml')
    }

    if (await toolchainEnvSync(ip, port)) {
      changed_li.push('etc/ops/toolchain.env')
    }

    changed_li.push(...(await anydbConfSync(ip, port, host_name)))

    const mise_changed = changed_li.some((line) =>
      line.includes('etc/mise/config.toml')
    )
    return [mise_changed, changed_li]
  }
