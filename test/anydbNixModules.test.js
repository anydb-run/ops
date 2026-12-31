import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import read from '@1-/read'
import write from '@3-/write'

const NIX_DIR = join(import.meta.dirname, '../nix/soft/anydb'),
  MODULE_LI = [
    'ipv6-freebind.nix',
    'mail.nix',
    'dns.nix',
    'dns-verify.nix',
    'compact.nix',
    'srv.nix',
    'default.nix',
    'service.nix'
  ],
  IPV4_RE = /(?<![\d.])\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(?![\d.])/g,
  IPV6_RE = /(?:[0-9a-f]{1,4}:){2,}[0-9a-f]{0,4}|::[0-9a-f]{0,4}/gi,
  ALLOWED_IPV4 = new Set(['127.0.0.1', '0.0.0.0']),
  ALLOWED_IPV6 = new Set(['::', '::1']),
  PYTHON = Bun.which('python3') || '/usr/bin/python3',
  STUB_IP = '#!/bin/sh\necho "ip $*"\n',
  HEREDOC_HEAD = 'python3 - "${ipCfgPath}" "${ndppdConf}" <<' + "'PY'",
  heredocBody = (source) => {
    const start = source.indexOf(HEREDOC_HEAD)
    expect(start).toBeGreaterThan(-1)
    const body_start = start + HEREDOC_HEAD.length,
      end = source.indexOf('\nPY', body_start)
    expect(end).toBeGreaterThan(body_start)
    return source.slice(body_start + 1, end)
  },
  ipAssert = (name, source) => {
    const bad_li = [
      ...(source.match(IPV4_RE) ?? []).filter(
        (addr) => !ALLOWED_IPV4.has(addr)
      ),
      ...(source.match(IPV6_RE) ?? [])
        .map((addr) => addr.replaceAll('[', '').replaceAll(']', ''))
        .filter((addr) => !ALLOWED_IPV6.has(addr))
    ].map((addr) => name + ':' + addr)
    expect(bad_li).toEqual([])
  }

test('anydb nix modules keep socket, firewall and IPv6 invariants', async () => {
  const text = new Map()
  for (const name of MODULE_LI) {
    text.set(name, await read(join(NIX_DIR, name)))
  }
  const mail_nix = text.get('mail.nix'),
    dns_nix = text.get('dns.nix'),
    dns_verify_nix = text.get('dns-verify.nix'),
    compact_nix = text.get('compact.nix'),
    ipv6_freebind_nix = text.get('ipv6-freebind.nix')
  expect(mail_nix).toContain('./ipv6-freebind.nix')
  expect(mail_nix).toContain('/etc/anydb/mail/ip.nt')
  for (const needle of [
    'after = ["anydb-peers-fw.service" "sys-tune.service" "anydb-ipv6-local-route.service"]',
    'wants = ["anydb-peers-fw.service" "anydb-ipv6-local-route.service"]',
    'ListenStream = [25 465 587]',
    'BindIPv6Only = "both"',
    'FreeBind = true',
    'Accept = "no"',
    'KeepAlive = true',
    'Backlog = 2048',
    'allowedTCPPorts = [25 465 587]'
  ]) {
    expect(mail_nix).toContain(needle)
  }
  for (const needle of [
    'ListenStream = ["[::]:53"]',
    'ListenDatagram = ["[::]:53"]',
    'BindIPv6Only = "both"',
    'FreeBind = true',
    'ReusePort = true',
    'allowedTCPPorts = [53]',
    'allowedUDPPorts = [53]'
  ]) {
    expect(dns_nix).toContain(needle)
  }
  for (const needle of [
    'ConditionPathExists = [bin configFile]',
    'Type = "notify"',
    'User = "anydb"',
    'ExecReload'
  ]) {
    expect(dns_verify_nix).toContain(needle)
  }
  expect(dns_verify_nix).not.toContain('allowedTCPPorts')
  expect(dns_verify_nix).not.toContain('allowedUDPPorts')
  for (const needle of [
    './service.nix',
    'execArgs = "--conf-dir /etc/anydb"',
    'extraConditionPaths = ["/etc/anydb/node.nt"]'
  ]) {
    expect(compact_nix).toContain(needle)
  }
  for (const needle of [
    '"net.ipv6.ip_nonlocal_bind" = 1',
    '"net.ipv4.ip_nonlocal_bind" = 1',
    'ndppdConf = "/run/anydb-ndppd/ndppd.conf"',
    'RuntimeDirectory = "anydb-ndppd"',
    'RuntimeDirectoryMode = "0750"',
    'RuntimeDirectoryPreserve = "yes"',
    'ConditionPathExists = ipCfgPath',
    'ConditionPathExists = ndppdConf',
    'requires = ["anydb-ipv6-local-route.service"]'
  ]) {
    expect(ipv6_freebind_nix).toContain(needle)
  }
  expect(text.get('srv.nix')).toContain('name = "anydbd"')
  expect(text.get('srv.nix')).toContain('configFile = "/etc/anydb/srv/node.nt"')
  expect(text.get('default.nix')).toContain('users.users.anydb')
  expect(text.get('service.nix')).toContain(
    'ConditionPathExists = [bin configFile] ++ extraConditionPaths'
  )
  expect(text.get('service.nix')).toContain(
    'execArgs ? "--conf-dir /etc/anydb"'
  )
  expect(text.get('service.nix')).not.toContain('--config')
  for (const needle of [
    'NoNewPrivileges = true;',
    'ProtectSystem = "strict";',
    'ProtectHome = true;',
    'PrivateTmp = true;',
    'ReadWritePaths = [work "-/run/anydb" "-/mnt/db"]'
  ]) {
    expect(text.get('service.nix')).toContain(needle)
  }
  expect(ipv6_freebind_nix).not.toContain('/run/anydb/')
  expect(ipv6_freebind_nix).not.toContain(
    'install -d -m 0750 -o root -g anydb /run/anydb'
  )
  for (const name of MODULE_LI) {
    ipAssert(name, text.get(name))
  }
})

test('ipv6-freebind python script tracks item indent, normalizes shorthand prefixes and fails closed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'anydb-ipv6-freebind-')),
    bin_dir = join(dir, 'bin'),
    script_path = join(dir, 'route.py'),
    cfg_path = join(dir, 'ip.nt'),
    ndppd_path = join(dir, 'ndppd.conf'),
    env = {
      ...process.env,
      PATH: bin_dir + ':' + (process.env.PATH ?? '')
    },
    run = (cfg_text) => {
      write(cfg_path, cfg_text)
      return spawnSync(PYTHON, [script_path, cfg_path, ndppd_path], {
        cwd: dir,
        env,
        encoding: 'utf8'
      })
    }
  try {
    const body = heredocBody(await read(join(NIX_DIR, 'ipv6-freebind.nix')))
    expect(body).toContain('import ipaddress')
    write(script_path, body)
    write(join(bin_dir, 'ip'), STUB_IP)
    await chmod(join(bin_dir, 'ip'), 0o755)
    const first = run(
        [
          'host_name: mail-a',
          'pool_li:',
          '  - default',
          'ipv6_prefix_li:',
          '  - prefix: 2001:db8:1::',
          '    prefix_len: 64',
          '    iface: eth0',
          '    enable_ndppd: true'
        ].join('\n') + '\n'
      ),
      ndppd_text = await read(ndppd_path)
    expect(first.status).toBe(0)
    expect(first.stdout).toContain(
      'ip -6 route replace local 2001:db8:1::/64 dev lo'
    )
    expect(ndppd_text).toContain('proxy eth0')
    expect(ndppd_text).toContain('rule 2001:db8:1::/64')
    expect((await stat(ndppd_path)).mode & 0o777).toBe(0o640)
    write(ndppd_path, 'stale\n')
    const second = run(
      [
        'host_name: mail-b',
        'pool_li:',
        '    - default',
        'ipv6_prefix_li:',
        '    - prefix: 2001:db8:0:9',
        '      prefix_len: 64',
        '      iface: eth0',
        '      enable_ndppd: false'
      ].join('\n') + '\n'
    )
    expect(second.status).toBe(0)
    expect(second.stdout).toContain(
      'ip -6 route replace local 2001:db8:0:9::/64 dev lo'
    )
    expect(existsSync(ndppd_path)).toBe(false)
    const third = run(
      [
        'host_name: mail-c',
        'pool_li:',
        '  - default',
        'ipv6_prefix_li:',
        '  - prefix: 2001:db8:2::',
        '    enable_ndppd: true'
      ].join('\n') + '\n'
    )
    expect(third.status).not.toBe(0)
    expect(third.stderr).toContain('enable_ndppd requires non-empty iface')
    expect(existsSync(ndppd_path)).toBe(false)
    const bad_iface = run(
      [
        'host_name: mail-d',
        'ipv6_prefix_li:',
        '  - prefix: 2001:db8:2::',
        '    iface: eth0 { evil }',
        '    enable_ndppd: true'
      ].join('\n') + '\n'
    )
    expect(bad_iface.status).not.toBe(0)
    expect(bad_iface.stderr).toContain('invalid iface name')

    const spaced_key = run(
      [
        'host_name: mail-e',
        'ipv6_prefix_li:',
        '  -  prefix : 2001:db8:3::',
        '    prefix_len : 64',
        '    iface : eth0',
        '    enable_ndppd : true'
      ].join('\n') + '\n'
    )
    expect(spaced_key.status).toBe(0)
    expect(spaced_key.stdout).toContain(
      'ip -6 route replace local 2001:db8:3::/64 dev lo'
    )

    const bad_plen = run(
      [
        'host_name: mail-f',
        'ipv6_prefix_li:',
        '  - prefix: 2001:db8:4::',
        '    prefix_len: 48'
      ].join('\n') + '\n'
    )
    expect(bad_plen.status).not.toBe(0)
    expect(bad_plen.stderr).toContain('only /64 IPv6 prefixes are supported')

    const embedded_plen = run(
      [
        'host_name: mail-g',
        'ipv6_prefix_li:',
        '  - prefix: 2001:db8:4::/48'
      ].join('\n') + '\n'
    )
    expect(embedded_plen.status).not.toBe(0)

    const inline_hash_bool = run(
      [
        'host_name: mail-h',
        'ipv6_prefix_li:',
        '  - prefix: 2001:db8:5::',
        '    iface: eth0',
        '    enable_ndppd: true # inline comment not allowed'
      ].join('\n') + '\n'
    )
    expect(inline_hash_bool.status).not.toBe(0)
    expect(inline_hash_bool.stderr).toContain('invalid enable_ndppd value')

    const invalid_bool = run(
      [
        'host_name: mail-i',
        'ipv6_prefix_li:',
        '  - prefix: 2001:db8:6::',
        '    enable_ndppd: yes'
      ].join('\n') + '\n'
    )
    expect(invalid_bool.status).not.toBe(0)
    expect(invalid_bool.stderr).toContain('invalid enable_ndppd value')

    const inline_hash_iface = run(
      [
        'host_name: mail-j',
        'ipv6_prefix_li:',
        '  - prefix: 2001:db8:7::',
        '    iface: eth0 # not stripped',
        '    enable_ndppd: true'
      ].join('\n') + '\n'
    )
    expect(inline_hash_iface.status).not.toBe(0)
    expect(inline_hash_iface.stderr).toContain('invalid iface name')

    const inline_section_val = run(
      ['host_name: mail-k', 'ipv6_prefix_li: []'].join('\n') + '\n'
    )
    expect(inline_section_val.status).not.toBe(0)
    expect(inline_section_val.stderr).toContain(
      'ipv6_prefix_li expects block list'
    )

    const orphan_prop = run(
      [
        'host_name: mail-l',
        'ipv6_prefix_li:',
        '  iface: eth0',
        '  - prefix: 2001:db8:8::'
      ].join('\n') + '\n'
    )
    expect(orphan_prop.status).not.toBe(0)
    expect(orphan_prop.stderr).toContain(
      'unexpected indented line in ipv6_prefix_li'
    )

    const bad_enable_indent = run(
      [
        'host_name: mail-m',
        'ipv6_prefix_li:',
        '  - prefix: 2001:db8:9::',
        '  iface: eth0',
        '  enable_ndppd: true'
      ].join('\n') + '\n'
    )
    expect(bad_enable_indent.status).not.toBe(0)
    expect(bad_enable_indent.stderr).toContain(
      'unexpected indented line in ipv6_prefix_li'
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
