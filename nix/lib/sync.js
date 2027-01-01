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
  ANYDB_TLS_CA_PATH,
  ANYDB_TLS_CERT_PATH,
  ANYDB_TLS_KEY_PATH,
  anydbClusterNeedsMtls,
  anydbCompactNtBuild,
  anydbEcProfileResolve,
  anydbMailNodeNtBuild,
  anydbNodeNtBuild,
  anydbPeersEnvBuild,
  anydbSrvNtBuild
} from './anydb.js'
import { anydbMailNtValidate } from './anydbMail.js'
import {
  anydbDkimNtValidate,
  anydbMailIpNtValidate,
  assertMailNodeNtU32
} from './anydbMailFiles.js'
import { anydbPkiEnsureCluster } from './anydbPki.js'
import { srvLauncherCheck, syncSrvConfig } from './anydbSrvConfig.js'
import { VPS_DISK_LAYOUT, VPS_SOFT, vpsConfMapLoad } from './gen.js'
import { LAYOUT_RAW_CNT } from './disk/plan.js'
import { diskSyncPasses } from './disk/rsync.js'
import { sha256Hex } from './hash.js'
import { DIR_CONF_DISK, DIR_DISK, SSH_KEY, SSH_PUB } from './path.js'
import { keyEnsure, scpPut, sshBash, sshHostBracket, sshOptLi } from './ssh.js'

const shellQuote = (val) => "'" + val.replaceAll("'", "'\\''") + "'",
  assertMailNodeNt = (content, name = '') =>
    assertMailNodeNtU32(content, name, 'mail node.nt'),
  remoteFileSync = async (
    ip,
    port,
    remote_path,
    content,
    mode = '644',
    post_sh = '',
    unit = '',
    { dirSh = '', preMvSh = '' } = {}
  ) => {
    const sha = sha256Hex(content),
      quoted = shellQuote(remote_path),
      unit_li = Array.isArray(unit) ? unit : unit ? [unit] : [],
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
      for (const u of unit_li) {
        await sshBash(
          ip,
          'if systemctl is-failed --quiet ' +
            u +
            '; then systemctl restart ' +
            u +
            '; fi',
          port
        )
      }
      return false
    }
    const dir = shellQuote(dirname(remote_path)),
      tmp = shellQuote(remote_path + '.tmp'),
      b64 = Buffer.from(content).toString('base64'),
      preMvCmd = typeof preMvSh === 'function' ? preMvSh(tmp) : preMvSh,
      line_li = [
        'set -euo pipefail',
        'umask 077',
        dirSh || 'mkdir -p ' + dir,
        "printf '%s' " + b64 + ' | base64 -d > ' + tmp,
        'chmod ' + mode + ' ' + tmp
      ]
    if (preMvCmd) line_li.push(preMvCmd)
    line_li.push('mv -f ' + tmp + ' ' + quoted)
    if (post_sh) line_li.push(post_sh)
    for (const u of unit_li) {
      line_li.push(
        'if systemctl list-unit-files ' +
          u +
          ' >/dev/null 2>&1; then systemctl restart ' +
          u +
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
      dest = 'root@' + sshHostBracket(ip) + ':' + remote_path,
      changes = new Set()
    for (const flags of diskSyncPasses(del)) {
      const { stdout } = await $`rsync ${flags} -e ${rsh} ${src} ${dest}`
      for (const line of stdout.trim().split('\n')) if (line) changes.add(line)
    }
    return [...changes]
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
  checkStorageGroup = (srv_li, conf_map) => {
    const profiles = new Set()
    for (const host of srv_li) {
      const name = host[HOST_NAME],
        raw_cnt = conf_map.get(name)[VPS_DISK_LAYOUT][LAYOUT_RAW_CNT]
      if (!raw_cnt)
        throw new Error('Missing RAW_LV_SIZE for AnyDB server ' + name)
      const { ec_k, ec_m } = anydbEcProfileResolve(srv_li, raw_cnt, ANYDB_NET)
      profiles.add(ec_k + '+' + ec_m)
    }
    if (profiles.size > 1)
      throw new Error('Inconsistent EC profiles in storage group')
  }

export const defaultRestartUnits = async (ip, port, unit_li, run = sshBash) => {
  if (!unit_li.length) return
  const cmds = unit_li.map((u) =>
    u === 'anydbd.service'
      ? [
          'if systemctl list-unit-files anydbd.service >/dev/null 2>&1; then',
          '  rc=0',
          '  bash -c ' + shellQuote(srvLauncherCheck) + ' || rc=$?',
          '  if [[ $rc -eq 0 ]]; then',
          '    systemctl restart anydbd.service',
          '  elif [[ $rc -eq 44 ]]; then',
          '    echo "Skipped anydbd restart: installed launcher does not match staged role files; switch the Nix system to activate it"',
          '  else',
          '    exit "$rc"',
          '  fi',
          'fi'
        ].join('\n')
      : 'if systemctl list-unit-files ' +
        u +
        ' >/dev/null 2>&1; then systemctl restart ' +
        u +
        '; fi'
  )
  const { stdout } = await run(
    ip,
    ['set -euo pipefail', ...cmds].join('\n'),
    port
  )
  if (stdout.trim()) console.log(stdout.trim())
}

export const SYNC_MISE_CHANGED = 0,
  SYNC_CHANGED_LI = 1,
  anydbTlsSync = async (
    ip,
    port,
    tls,
    {
      fileSync = remoteFileSync,
      restartUnits = (unit_li) => defaultRestartUnits(ip, port, unit_li),
      autoRestart = true
    } = {}
  ) => {
    if (!tls) return []
    const dirSh =
        'install -d -m 0750 /etc/anydb/tls && if getent group anydb >/dev/null 2>&1; then chown root:anydb /etc/anydb/tls; fi',
      preMvSh = (tmp) =>
        'if getent group anydb >/dev/null 2>&1; then chown root:anydb ' +
        tmp +
        '; fi',
      spec_li = [
        [ANYDB_TLS_CA_PATH, tls.caCertPem, '644'],
        [ANYDB_TLS_CERT_PATH, tls.certPem, '644'],
        [ANYDB_TLS_KEY_PATH, tls.keyPem, '640']
      ],
      synced_li = []
    for (const [path, content, mode] of spec_li) {
      if (
        await fileSync(ip, port, path, content, mode, '', '', {
          dirSh,
          preMvSh
        })
      ) {
        synced_li.push(path.replace(/^\//, ''))
      }
    }
    if (autoRestart && synced_li.length) {
      const unit_li = []
      if (tls.isSrv) unit_li.push('anydbd.service')
      if (tls.isCompact) unit_li.push('anydb-compactd.service')
      if (tls.isMail) unit_li.push('anydb-mail.service')
      await restartUnits(unit_li)
    }
    return synced_li
  },
  anydbConfSync = async (ip, port, plan, deps = {}) => {
    if (!plan) return []
    const [peers, node, compact, entries, tls, mail] = plan,
      fileSync = deps.fileSync ?? remoteFileSync,
      srvSync =
        deps.srvSync ??
        ((list) => syncSrvConfig(list, (script) => sshBash(ip, script, port))),
      restartUnits =
        deps.restartUnits ??
        ((unit_li) => defaultRestartUnits(ip, port, unit_li)),
      preMvSh = (tmp) =>
        'if getent group anydb >/dev/null 2>&1; then chown root:anydb ' +
        tmp +
        '; fi',
      synced_li = []
    let mail_enable_ndppd = false
    if (mail) {
      anydbMailNtValidate(mail.mailNt)
      mail_enable_ndppd = anydbMailIpNtValidate(mail.ipNt).enableNdppd
      anydbDkimNtValidate(mail.dkimNt)
      if (!node && mail.nodeNt !== undefined && mail.nodeNt !== null) {
        assertMailNodeNt(mail.nodeNt)
      }
    }
    const tls_changed = tls
      ? await anydbTlsSync(ip, port, tls, { ...deps, autoRestart: false })
      : []
    synced_li.push(...tls_changed)
    if (
      await fileSync(
        ip,
        port,
        '/etc/anydb/peers.env',
        peers,
        '600',
        '',
        'anydb-peers-fw.service'
      )
    ) {
      synced_li.push('etc/anydb/peers.env')
    }
    let compact_cfg_changed = false,
      mail_node_changed = false
    if (node) {
      for (const [name, content] of [
        ['node.nt', node],
        ['compact.nt', compact]
      ]) {
        const path = '/etc/anydb/' + name
        if (
          await fileSync(ip, port, path, content, '640', '', '', { preMvSh })
        ) {
          synced_li.push('etc/anydb/' + name)
          compact_cfg_changed = true
          if (name === 'node.nt') mail_node_changed = true
        }
      }
    }
    let mail_cfg_changed = false,
      mail_ip_changed = false
    if (mail) {
      const mailDirSh =
          'install -d -m 0750 /etc/anydb/mail && if getent group anydb >/dev/null 2>&1; then chown root:anydb /etc/anydb/mail; fi',
        mail_spec_li = [
          ['/etc/anydb/mail.nt', mail.mailNt, { preMvSh }],
          ['/etc/anydb/mail/ip.nt', mail.ipNt, { dirSh: mailDirSh, preMvSh }],
          ['/etc/anydb/dkim.nt', mail.dkimNt, { preMvSh }]
        ]
      if (!node && mail.nodeNt !== undefined && mail.nodeNt !== null) {
        mail_spec_li.push(['/etc/anydb/node.nt', mail.nodeNt, { preMvSh }])
      }
      for (const [path, content, extra] of mail_spec_li) {
        if (await fileSync(ip, port, path, content, '640', '', '', extra)) {
          synced_li.push(path.replace(/^\//, ''))
          mail_cfg_changed = true
          if (path === '/etc/anydb/mail/ip.nt') mail_ip_changed = true
        }
      }
    }
    const srv_changed = entries ? await srvSync(entries) : []
    synced_li.push(...srv_changed)

    const restart_li = []
    if (tls?.isSrv && (tls_changed.length > 0 || srv_changed.length > 0)) {
      restart_li.push('anydbd.service')
    }
    if ((tls?.isCompact && tls_changed.length > 0) || compact_cfg_changed) {
      restart_li.push('anydb-compactd.service')
    }
    if (mail_ip_changed) {
      restart_li.push('anydb-ipv6-local-route.service')
      if (mail_enable_ndppd) restart_li.push('anydb-ndppd.service')
    }
    if (
      mail_cfg_changed ||
      (mail_node_changed && (mail || tls?.isMail)) ||
      (tls?.isMail && tls_changed.length > 0)
    ) {
      restart_li.push('anydb-mail.service')
    }
    if (restart_li.length) {
      await restartUnits(restart_li)
    }
    return synced_li
  },
  // Render the whole batch from one inventory before the first build, switch or transfer.
  anydbPlan = async (name_li, opts = {}) => {
    const plan = new Map()
    if (!name_li.length) return plan
    const conf_map = await vpsConfMapLoad(),
      selected = new Set(name_li),
      has = (host, role) =>
        conf_map.get(host[HOST_NAME])?.[VPS_SOFT].includes(role),
      server = (host) => has(host, 'anydb/srv'),
      compactor = (host) => has(host, 'anydb/compact'),
      mailer = (host) => has(host, 'anydb/mail'),
      mail_plan = opts?.mailPlan,
      mailCfgFor = (host_name) => {
        if (!mail_plan) return null
        if (mail_plan instanceof Map) return mail_plan.get(host_name) ?? null
        return Object.prototype.hasOwnProperty.call(mail_plan, host_name)
          ? (mail_plan[host_name] ?? null)
          : null
      },
      mailActive = (host) =>
        mailer(host) && mailCfgFor(host[HOST_NAME]) !== null,
      cluster_li = CONF_HOST_LI.filter(
        (host) => server(host) || compactor(host) || mailActive(host)
      ),
      target_li = cluster_li.filter((host) => selected.has(host[HOST_NAME]))
    if (!target_li.length) return plan
    const srv_li = cluster_li.filter(server),
      has_dedicated_compact = cluster_li.some(compactor),
      need_mtls = anydbClusterNeedsMtls(cluster_li, ANYDB_NET, opts),
      pki = need_mtls
        ? await (opts.pkiEnsure ?? anydbPkiEnsureCluster)(
            cluster_li,
            ANYDB_NET,
            {
              pkiDir: opts.pkiDir,
              targetHostLi: target_li,
              extra_ip_li: opts?.extra_ip_li
            }
          )
        : null,
      peers = anydbPeersEnvBuild(cluster_li, ANYDB_NET, {
        extra_ip_li: opts?.extra_ip_li,
        ...(opts?.valkey_enabled !== undefined
          ? { valkey_enabled: opts.valkey_enabled }
          : {}),
        ...(opts?.valkey_listen !== undefined
          ? { valkey_listen: opts.valkey_listen }
          : {}),
        ...(opts?.valkey_tls_listen !== undefined
          ? { valkey_tls_listen: opts.valkey_tls_listen }
          : {}),
        ...(opts?.worker_enabled !== undefined
          ? { worker_enabled: opts.worker_enabled }
          : {}),
        ...(opts?.worker_http_listen !== undefined
          ? { worker_http_listen: opts.worker_http_listen }
          : {}),
        ...(opts?.peer_port_li !== undefined
          ? { peer_port_li: opts.peer_port_li }
          : {})
      })
    checkStorageGroup(srv_li, conf_map)
    for (const host of target_li) {
      const name = host[HOST_NAME],
        raw_cnt = conf_map.get(name)[VPS_DISK_LAYOUT][LAYOUT_RAW_CNT],
        is_srv = server(host),
        compact = compactor(host) && srv_li.length > 0,
        mail_cfg = mailActive(host) ? mailCfgFor(name) : null,
        is_mail = mail_cfg !== null,
        host_cert = pki?.hosts.get(name),
        tls_bundle = host_cert
          ? {
              caCertPem: pki.caCertPem,
              certPem: host_cert.certPem,
              keyPem: host_cert.keyPem,
              isSrv: is_srv,
              isCompact: compact,
              ...(is_mail ? { isMail: true } : {})
            }
          : null,
        node_nt = compact
          ? anydbNodeNtBuild(host, srv_li, ANYDB_NET, {
              peer_mtls: need_mtls,
              multi_channel: opts?.multi_channel,
              extra_ip_li: opts?.extra_ip_li
            })
          : null
      let mail_bundle = null
      if (is_mail) {
        if (compact) {
          throw new Error(
            'Cannot co-deploy anydb/compact and anydb/mail on host ' +
              name +
              ': /etc/anydb/node.nt node_id conflicts'
          )
        }
        anydbMailNtValidate(mail_cfg.mailNt)
        const ip_summary = anydbMailIpNtValidate(mail_cfg.ipNt)
        anydbDkimNtValidate(mail_cfg.dkimNt)
        const mail_node_nt =
          mail_cfg.nodeNt !== undefined && mail_cfg.nodeNt !== null
            ? mail_cfg.nodeNt
            : anydbMailNodeNtBuild(host, srv_li, ANYDB_NET, {
                node_id: mail_cfg.nodeId,
                admin_listen: mail_cfg.adminListen,
                admin_uds: mail_cfg.adminUds,
                peer_listen: mail_cfg.peerListen,
                host_li: cluster_li,
                colocated: is_srv,
                peer_mtls: need_mtls,
                multi_channel: opts?.multi_channel,
                extra_ip_li: opts?.extra_ip_li
              })
        assertMailNodeNt(mail_node_nt, name)
        mail_bundle = {
          mailNt: mail_cfg.mailNt,
          ipNt: mail_cfg.ipNt,
          dkimNt: mail_cfg.dkimNt,
          nodeNt: mail_node_nt,
          enableNdppd: ip_summary.enableNdppd
        }
      }
      const entry = [
        peers,
        node_nt,
        compact ? anydbCompactNtBuild(host, srv_li, ANYDB_NET) : null,
        is_srv
          ? anydbSrvNtBuild(host, srv_li, ANYDB_NET, raw_cnt, {
              has_dedicated_compact,
              peer_mtls: need_mtls,
              ...(opts?.worker_enabled !== undefined
                ? { worker_enabled: opts.worker_enabled }
                : {}),
              ...(opts?.worker_http_listen !== undefined
                ? { worker_http_listen: opts.worker_http_listen }
                : {}),
              ...(opts?.valkey_enabled !== undefined
                ? { valkey_enabled: opts.valkey_enabled }
                : {}),
              ...(opts?.valkey_listen !== undefined
                ? { valkey_listen: opts.valkey_listen }
                : {}),
              ...(opts?.valkey_tls_listen !== undefined
                ? { valkey_tls_listen: opts.valkey_tls_listen }
                : {}),
              multi_channel: opts?.multi_channel,
              extra_ip_li: opts?.extra_ip_li
            })
          : null,
        tls_bundle
      ]
      if (mail_bundle) entry.push(mail_bundle)
      plan.set(name, entry)
    }
    return plan
  },
  diskSync = async (ip, port = 22, host_name = '', plan) => {
    const batch = plan ?? (await anydbPlan(host_name ? [host_name] : [])),
      changed_li = [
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

    changed_li.push(...(await anydbConfSync(ip, port, batch.get(host_name))))

    const mise_changed = changed_li.some((line) =>
      line.includes('etc/mise/config.toml')
    )
    return [mise_changed, changed_li]
  }
