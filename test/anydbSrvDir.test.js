import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { sshHostUnbracket } from '../nix/lib/ssh.js'

// Bundle the real generator without loading host inventory or mutating global mocks.
const result = await Bun.build({
    entrypoints: [import.meta.dirname + '/../nix/lib/anydb.js'],
    target: 'bun',
    plugins: [
      {
        name: 'synthetic-network',
        setup(build) {
          build.onResolve(
            {
              filter:
                /^(conf\/net\/easytier|lib\/host\/flat|lib\/net\/easytier)\.js$/
            },
            ({ path }) => ({ path, namespace: 'fixture' })
          )
          build.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
            contents: [
              'export default []',
              'export const HOST_NAME=0,HOST_IPV4=1,HOST_IPV6=4',
              'export const CFG_CIDR_PREFIX=2,ET_IP=1,etNodeLi=()=>[],etMeshCidr=()=>""'
            ].join('\n'),
            loader: 'js'
          }))
        }
      }
    ]
  }),
  {
    anydbMailNodeNtBuild,
    anydbNodeNtBuild,
    anydbPeersEnvBuild,
    anydbSrvNtBuild
  } = await import(
    'data:text/javascript;base64,' +
      Buffer.from(await result.outputs[0].arrayBuffer()).toString('base64')
  ),
  host = (i) => ['srv-' + i, '192.0.2.' + i, 24, '', '2001:db8::' + i],
  hosts = [host(3), host(1), host(2)],
  net = { rpc_port: 9000 }

test('server directory preserves unsorted node identity, storage and role defaults', () => {
  const entries = anydbSrvNtBuild(hosts[1], hosts, net),
    files = new Map(entries)
  expect(entries.length).toBe(8)
  expect([...files.keys()].sort()).toEqual([
    'compact.nt',
    'cron.nt',
    'node.nt',
    'obj.nt',
    'pg.nt',
    's3.nt',
    'valkey.nt',
    'worker.nt'
  ])
  expect(files.get('node.nt')).toBe(
    `node_id: 2
data_dir: /var/lib/anydb/srv
uds_dir: /run/anydb
admin_uds: /run/anydb/admin.sock
admin_listen: 127.0.0.1:9100
worker_core_cnt: 6
pin_cpu_li: 1,2,3,4,5,6,7
peer_listen: 192.0.2.1:9000
tls:
  peer_ca_cert: /etc/anydb/tls/peer-ca.pem
  peer_cert: /etc/anydb/tls/peer.pem
  peer_key: /etc/anydb/tls/peer.key
kv_enabled: true
consensus_enabled: true
kv_peer_li:
  - 192.0.2.1:9000
  - 192.0.2.2:9000
  - 192.0.2.3:9000
obj_peer_li:
  - 192.0.2.1:9001
  - 192.0.2.2:9001
  - 192.0.2.3:9001
consensus:
  cluster_id: 1
  consensus_peer_li:
    - 2@192.0.2.1:9002
    - 3@192.0.2.2:9002
    - 1@192.0.2.3:9002
`
  )
  expect(files.get('obj.nt')).toBe(
    `enabled: true
nvme_li:
  -
    path: /dev/anydb/raw0
    ec_k: 4
    ec_m: 2
  -
    path: /dev/anydb/raw1
    ec_k: 4
    ec_m: 2
`
  )
  expect(files.get('pg.nt')).toBe('enabled: true\nplain_listen: 0.0.0.0:5432\n')
  expect(files.get('s3.nt')).toBe('enabled: true\nlisten: 0.0.0.0:9010\n')
  expect(files.get('valkey.nt')).toBe(
    'enabled: true\nplain_listen: 127.0.0.1:6379\n'
  )
  expect(files.get('worker.nt')).toBe('enabled: false\n')
  for (const name of ['cron.nt', 'compact.nt']) {
    expect(files.get(name)).toBe('enabled: true\n')
  }
})

test('non-voter keeps peers, absolute key path, lease and custom ports', () => {
  const cluster = [...hosts, host(4)],
    conf = { rpc_port: 9200, lease_ttl_ms: 6500, heartbeat_ms: 900 },
    files = new Map(
      anydbSrvNtBuild(cluster[3], cluster, conf, 1, {
        has_dedicated_compact: true,
        shard_count: 1024,
        heartbeat_ms: 750,
        node_key: '/etc/anydb/keys/node.key',
        pg_listen: '127.0.0.1:5544',
        s3_listen: '[::1]:9110',
        valkey_listen: '127.0.0.1:16379',
        valkey_tls_listen: '127.0.0.1:16380'
      })
    ),
    node = files.get('node.nt')
  expect(node).toContain('node_id: 4\n')
  expect(node).toContain('node_key: /etc/anydb/keys/node.key\n')
  expect(node).toContain('consensus_enabled: false\n')
  expect(node).toContain('peer_listen: 192.0.2.4:9200\n')
  expect(node).toContain('  - 192.0.2.4:9201\n')
  expect(node).toContain(
    'consensus:\n  shard_count: 1024\n  lease_ttl_ms: 6500\n  heartbeat_ms: 750\n  consensus_peer_li:\n    - 2@192.0.2.1:9202\n'
  )
  expect(node).not.toContain('4@192.0.2.4')
  expect(files.get('compact.nt')).toBe('enabled: false\n')
  expect(files.get('obj.nt')).toContain('    path: /dev/anydb/raw\n')
  expect(files.get('pg.nt')).toContain('plain_listen: 127.0.0.1:5544\n')
  expect(files.get('s3.nt')).toContain('listen: [::1]:9110\n')
  expect(files.get('valkey.nt')).toBe(
    'enabled: true\nplain_listen: 127.0.0.1:16379\ntls_listen: 127.0.0.1:16380\n'
  )
})

test('valkey.nt accepts net config overrides while opts take precedence', () => {
  const from_net = new Map(
      anydbSrvNtBuild(hosts[0], hosts, {
        ...net,
        valkey_listen: '127.0.0.1:26379',
        valkey_tls_listen: '127.0.0.1:26380'
      })
    ).get('valkey.nt'),
    from_opts = new Map(
      anydbSrvNtBuild(
        hosts[0],
        hosts,
        {
          ...net,
          valkey_listen: '127.0.0.1:26379',
          valkey_tls_listen: '127.0.0.1:26380'
        },
        1,
        { valkey_listen: '127.0.0.1:36379' }
      )
    ).get('valkey.nt')
  expect(from_net).toBe(
    'enabled: true\nplain_listen: 127.0.0.1:26379\ntls_listen: 127.0.0.1:26380\n'
  )
  expect(from_opts).toBe(
    'enabled: true\nplain_listen: 127.0.0.1:36379\ntls_listen: 127.0.0.1:26380\n'
  )
})

test('worker.nt defaults to disabled and respects net_cfg and opts overrides', () => {
  const from_net = new Map(
      anydbSrvNtBuild(hosts[0], hosts, { ...net, worker_enabled: true })
    ).get('worker.nt'),
    from_opts = new Map(
      anydbSrvNtBuild(hosts[0], hosts, { ...net, worker_enabled: false }, 1, {
        worker_enabled: true
      })
    ).get('worker.nt'),
    from_opts_off = new Map(
      anydbSrvNtBuild(hosts[0], hosts, { ...net, worker_enabled: true }, 1, {
        worker_enabled: false
      })
    ).get('worker.nt'),
    with_listen_net = new Map(
      anydbSrvNtBuild(hosts[0], hosts, {
        ...net,
        worker_enabled: true,
        worker_http_listen: '0.0.0.0:8787'
      })
    ).get('worker.nt'),
    with_listen_opts = new Map(
      anydbSrvNtBuild(
        hosts[0],
        hosts,
        {
          ...net,
          worker_enabled: true,
          worker_http_listen: '0.0.0.0:8787'
        },
        1,
        { worker_http_listen: '[::]:18787' }
      )
    ).get('worker.nt')
  expect(from_net).toBe('enabled: true\n')
  expect(from_opts).toBe('enabled: true\n')
  expect(from_opts_off).toBe('enabled: false\n')
  expect(with_listen_net).toBe('enabled: true\nlisten: 0.0.0.0:8787\n')
  expect(with_listen_opts).toBe('enabled: true\nlisten: [::]:18787\n')
  for (const bad of ['true', 1, null, {}]) {
    expect(() =>
      anydbSrvNtBuild(hosts[0], hosts, { ...net, worker_enabled: bad })
    ).toThrow()
  }
  for (const bad of ['', 'bad-addr', '127.0.0.1:0', null]) {
    expect(() =>
      anydbSrvNtBuild(hosts[0], hosts, {
        ...net,
        worker_enabled: true,
        worker_http_listen: bad
      })
    ).toThrow()
  }
})

test('anydbPeersEnvBuild keeps default ports and appends non-loopback valkey/worker or peer_port_li', () => {
  const default_env = anydbPeersEnvBuild(hosts, { ...net, compact_port: 9310 }),
    loopback_env = anydbPeersEnvBuild(hosts, {
      ...net,
      compact_port: 9310,
      valkey_listen: '127.0.0.1:6379',
      worker_enabled: true,
      worker_http_listen: '[::1]:8787'
    }),
    bench_env = anydbPeersEnvBuild(
      hosts,
      { ...net, compact_port: 9310 },
      {
        valkey_listen: '0.0.0.0:6379',
        worker_enabled: true,
        worker_http_listen: '0.0.0.0:8787',
        peer_port_li: [6379, 9400]
      }
    )
  expect(default_env).toContain('PORTS="9000 9001 9002 9310"\n')
  expect(loopback_env).toContain('PORTS="9000 9001 9002 9310"\n')
  expect(bench_env).toContain('PORTS="9000 9001 9002 9310 6379 8787 9400"\n')
})

test('valkey.nt supports explicit enable flag while defaulting to enabled', () => {
  const from_net = new Map(
      anydbSrvNtBuild(hosts[0], hosts, { ...net, valkey_enabled: false })
    ).get('valkey.nt'),
    from_opts = new Map(
      anydbSrvNtBuild(hosts[0], hosts, { ...net, valkey_enabled: true }, 1, {
        valkey_enabled: false
      })
    ).get('valkey.nt'),
    from_opts_on = new Map(
      anydbSrvNtBuild(hosts[0], hosts, { ...net, valkey_enabled: false }, 1, {
        valkey_enabled: true
      })
    ).get('valkey.nt')
  expect(from_net).toBe('enabled: false\nplain_listen: 127.0.0.1:6379\n')
  expect(from_opts).toBe('enabled: false\nplain_listen: 127.0.0.1:6379\n')
  expect(from_opts_on).toBe('enabled: true\nplain_listen: 127.0.0.1:6379\n')
  for (const bad of ['true', 1, null, {}]) {
    expect(() =>
      anydbSrvNtBuild(hosts[0], hosts, { ...net, valkey_enabled: bad })
    ).toThrow()
    expect(() =>
      anydbSrvNtBuild(hosts[0], hosts, net, 1, { valkey_enabled: bad })
    ).toThrow()
  }
})

test('valkey_listen and valkey_tls_listen reject unsafe or invalid addresses', () => {
  const bad_li = [
    '',
    '   ',
    ' 127.0.0.1:6379 ',
    '127.0.0.1:6379\n',
    '127.0.0.1:6379\r',
    '127.0.0.1:6379\0',
    '127.0.0.1\r\n:6379',
    '127.0.0.1\0:6379',
    6379,
    null,
    true,
    false,
    {},
    '127.0.0.1',
    'localhost',
    ':6379',
    '127.0.0.1:0',
    '127.0.0.1:06379',
    '127.0.0.1:-1',
    '127.0.0.1:+6379',
    '127.0.0.1:abc',
    '127.0.0.1:6379a',
    '127.0.0.1:65536',
    '[::1]',
    '[::1]:0',
    '[::1]:06379',
    '[ ::1]:06379',
    '[::1]:65536',
    '::1:6379',
    '[host]:6379',
    '[:::]:6379',
    '[1::2::3]:6379',
    '999.1.1.1:6379',
    '127.00.00.01:6379',
    'foo$bar:6379',
    '127.0.0.1 :6379'
  ]
  for (const bad of bad_li) {
    expect(() =>
      anydbSrvNtBuild(hosts[0], hosts, { ...net, valkey_listen: bad })
    ).toThrow()
    expect(() =>
      anydbSrvNtBuild(hosts[0], hosts, net, 1, { valkey_listen: bad })
    ).toThrow()
    expect(() =>
      anydbSrvNtBuild(hosts[0], hosts, { ...net, valkey_tls_listen: bad })
    ).toThrow()
    expect(() =>
      anydbSrvNtBuild(hosts[0], hosts, net, 1, { valkey_tls_listen: bad })
    ).toThrow()
  }
  // Empty listen must not swallow a valid value from the other source.
  expect(() =>
    anydbSrvNtBuild(
      hosts[0],
      hosts,
      { ...net, valkey_listen: '127.0.0.1:26379' },
      1,
      { valkey_listen: '' }
    )
  ).toThrow()
  expect(() =>
    anydbSrvNtBuild(
      hosts[0],
      hosts,
      { ...net, valkey_tls_listen: '127.0.0.1:26380' },
      1,
      { valkey_tls_listen: '' }
    )
  ).toThrow()
  // A null override must not fall back to a valid value in net_cfg.
  expect(() =>
    anydbSrvNtBuild(
      hosts[0],
      hosts,
      { ...net, valkey_listen: '127.0.0.1:26379' },
      1,
      { valkey_listen: null }
    )
  ).toThrow()
  expect(() =>
    anydbSrvNtBuild(
      hosts[0],
      hosts,
      { ...net, valkey_tls_listen: '127.0.0.1:26380' },
      1,
      { valkey_tls_listen: null }
    )
  ).toThrow()
  // A plain host name is still accepted.
  expect(
    new Map(
      anydbSrvNtBuild(
        hosts[0],
        hosts,
        { ...net, valkey_listen: 'localhost:16379' },
        1
      )
    ).get('valkey.nt')
  ).toContain('plain_listen: localhost:16379\n')
})

test('IPv6 listeners and dual-stack peers retain the correct plane', () => {
  const build = (ip_mode, opts = {}) =>
      new Map(anydbSrvNtBuild(hosts[0], hosts, { ...net, ip_mode }, 2, opts)),
    v6 = build('ipv6'),
    dual_files = build('dual'),
    dual = dual_files.get('node.nt'),
    dual_override = build('dual', {
      admin_listen: '127.0.0.1:19100',
      pg_listen: '0.0.0.0:15432',
      s3_listen: '0.0.0.0:19010',
      valkey_listen: '127.0.0.1:16379'
    })
  expect(v6.get('node.nt')).toContain('peer_listen: [2001:db8::3]:9000\n')
  expect(v6.get('node.nt')).toContain('admin_listen: [::1]:9100\n')
  expect(dual).toContain('admin_listen: [::1]:9100\n')
  expect(v6.get('pg.nt')).toContain('plain_listen: [::]:5432\n')
  expect(dual_files.get('pg.nt')).toBe(
    'enabled: true\nplain_listen: [::]:5432\n'
  )
  expect(v6.get('s3.nt')).toContain('listen: [::]:9010\n')
  expect(dual_files.get('s3.nt')).toBe('enabled: true\nlisten: [::]:9010\n')
  expect(v6.get('valkey.nt')).toBe('enabled: true\nplain_listen: [::1]:6379\n')
  expect(dual_files.get('valkey.nt')).toBe(
    'enabled: true\nplain_listen: [::1]:6379\n'
  )
  expect(dual_override.get('node.nt')).toContain(
    'admin_listen: 127.0.0.1:19100\n'
  )
  expect(dual_override.get('pg.nt')).toBe(
    'enabled: true\nplain_listen: 0.0.0.0:15432\n'
  )
  expect(dual_override.get('s3.nt')).toBe(
    'enabled: true\nlisten: 0.0.0.0:19010\n'
  )
  expect(dual_override.get('valkey.nt')).toBe(
    'enabled: true\nplain_listen: 127.0.0.1:16379\n'
  )
  expect(dual).toContain('  - [2001:db8::1]:9000\n')
  expect(dual).toContain('  - 192.0.2.1:9001\n')
  expect(dual).toContain(
    '  consensus_peer_li:\n' +
      '    - 2@192.0.2.1:9002\n' +
      '    - 2@[2001:db8::1]:9002\n' +
      '    - 3@192.0.2.2:9002\n' +
      '    - 3@[2001:db8::2]:9002\n' +
      '    - 1@192.0.2.3:9002\n' +
      '    - 1@[2001:db8::3]:9002\n'
  )
  expect(dual.match(/@/g)).toHaveLength(6)
})

test('anydbMailNodeNtBuild uses [::1]:9101 in dual mode and sshBash/sshReinstallForget format IPv6 addresses', async () => {
  const mail_host = ['mail-1', '198.51.100.1', 24, '', '2001:db8::1'],
    mail_dual = anydbMailNodeNtBuild(mail_host, hosts, {
      ...net,
      ip_mode: 'dual'
    })
  expect(mail_dual).toContain('admin_listen: [::1]:9101\n')

  const dir = await mkdtemp(join(tmpdir(), 'ssh-bracket-'))
  try {
    const key_path = join(dir, 'id_ed25519')
    await writeFile(key_path, 'test-key')
    const ssh_result = await Bun.build({
        entrypoints: [import.meta.dirname + '/__ssh_harness__.js'],
        target: 'bun',
        plugins: [
          {
            name: 'synthetic-ssh',
            setup(build) {
              build.onResolve(
                { filter: /__ssh_harness__\.js$/ },
                ({ path }) => ({ path, namespace: 'ssh-fixture' })
              )
              build.onResolve({ filter: /^\.\.\/nix\/lib\/ssh\.js$/ }, () => ({
                path: resolve(import.meta.dirname, '../nix/lib/ssh.js')
              }))
              build.onResolve(
                { filter: /^(lib\/zx\.js|\.\/path\.js)$/ },
                ({ path }) => ({ path, namespace: 'ssh-fixture' })
              )
              build.onLoad(
                { filter: /.*/, namespace: 'ssh-fixture' },
                ({ path }) => {
                  if (path.endsWith('__ssh_harness__.js')) {
                    return {
                      contents:
                        'export { sshBash, sshReinstallForget } from "../nix/lib/ssh.js"\nexport { ssh_calls } from "lib/zx.js"\n',
                      loader: 'js'
                    }
                  }
                  if (path === './path.js') {
                    return {
                      contents:
                        'export const SSH_KEY = ' + JSON.stringify(key_path),
                      loader: 'js'
                    }
                  }
                  return {
                    contents: [
                      'export const ssh_calls = []',
                      'const zx = (strings, ...values) => {',
                      '  ssh_calls.push({ strings: [...strings], values })',
                      '  const proc = Promise.resolve({ exitCode: 0, stdout: "", stderr: "" })',
                      '  proc.quiet = () => proc',
                      '  proc.nothrow = () => proc',
                      '  proc.stdin = { write: () => {}, end: () => {} }',
                      '  return proc',
                      '}',
                      'export default zx'
                    ].join('\n'),
                    loader: 'js'
                  }
                }
              )
            }
          }
        ]
      }),
      { sshBash, sshReinstallForget, ssh_calls } = await import(
        'data:text/javascript;base64,' +
          Buffer.from(await ssh_result.outputs[0].arrayBuffer()).toString(
            'base64'
          )
      )

    expect(sshHostUnbracket('198.51.100.1')).toBe('198.51.100.1')
    expect(sshHostUnbracket('2001:db8::1')).toBe('2001:db8::1')
    expect(sshHostUnbracket('[2001:db8::1]')).toBe('2001:db8::1')
    expect(sshHostUnbracket(' [2001:db8::1] ')).toBe('2001:db8::1')

    await sshBash('198.51.100.1', 'true')
    await sshBash('2001:db8::1', 'true')
    await sshBash('[2001:db8::1]', 'true')
    expect(ssh_calls.map((c) => c.values[2])).toEqual([
      'root@198.51.100.1',
      'root@2001:db8::1',
      'root@2001:db8::1'
    ])

    ssh_calls.length = 0
    await sshReinstallForget('198.51.100.1', 22)
    await sshReinstallForget('2001:db8::1', 22)
    await sshReinstallForget('[2001:db8::1]', 22)
    await sshReinstallForget('198.51.100.1', 2222)
    await sshReinstallForget('2001:db8::1', 2222)
    await sshReinstallForget('[2001:db8::1]', 2222)
    expect(ssh_calls.map((c) => c.values.at(-1))).toEqual([
      '198.51.100.1',
      '2001:db8::1',
      '2001:db8::1',
      '[198.51.100.1]:2222',
      '[2001:db8::1]:2222',
      '[2001:db8::1]:2222'
    ])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('admin_listen, pg_listen, and s3_listen support net_cfg fallback, opts override, and reject invalid/null values', () => {
  const from_net = new Map(
      anydbSrvNtBuild(hosts[0], hosts, {
        ...net,
        admin_listen: '127.0.0.1:19100',
        pg_listen: '0.0.0.0:15432',
        s3_listen: '0.0.0.0:19010'
      })
    ),
    from_opts = new Map(
      anydbSrvNtBuild(
        hosts[0],
        hosts,
        {
          ...net,
          admin_listen: '127.0.0.1:19100',
          pg_listen: '0.0.0.0:15432',
          s3_listen: '0.0.0.0:19010'
        },
        1,
        {
          admin_listen: '[::1]:29100',
          pg_listen: '[::]:25432',
          s3_listen: '[::]:29010'
        }
      )
    )
  expect(from_net.get('node.nt')).toContain('admin_listen: 127.0.0.1:19100\n')
  expect(from_net.get('pg.nt')).toBe(
    'enabled: true\nplain_listen: 0.0.0.0:15432\n'
  )
  expect(from_net.get('s3.nt')).toBe('enabled: true\nlisten: 0.0.0.0:19010\n')
  expect(from_opts.get('node.nt')).toContain('admin_listen: [::1]:29100\n')
  expect(from_opts.get('pg.nt')).toBe(
    'enabled: true\nplain_listen: [::]:25432\n'
  )
  expect(from_opts.get('s3.nt')).toBe('enabled: true\nlisten: [::]:29010\n')

  for (const key of ['admin_listen', 'pg_listen', 's3_listen']) {
    for (const bad of [null, '', 'bad-listen', '127.0.0.1:0']) {
      expect(() =>
        anydbSrvNtBuild(hosts[0], hosts, { ...net, [key]: bad })
      ).toThrow()
      expect(() =>
        anydbSrvNtBuild(
          hosts[0],
          hosts,
          { ...net, [key]: '127.0.0.1:19999' },
          1,
          { [key]: bad }
        )
      ).toThrow()
    }
  }
})

test('rejects ambiguous identities, unsupported metadata and invalid settings', () => {
  expect(() => anydbSrvNtBuild(hosts[0], [...hosts, hosts[0]], net)).toThrow(
    'Duplicate'
  )
  for (const bad of [
    { node_key: 'relative' },
    { node_key: '/foo\nnode_id: 9' },
    { rpc_port: 65534 },
    { heartbeat_ms: 0 },
    { lease_ttl_ms: -1 },
    { shard_count: 2 ** 32 }
  ]) {
    expect(() => anydbSrvNtBuild(hosts[0], hosts, { ...net, ...bad })).toThrow()
  }
})

test('multi_channel renders peer_listen_li and advertise_endpoint_li in server node.nt', () => {
  const mc_net = {
      ...net,
      ip_mode: 'dual',
      multi_channel: true,
      extra_ip_li: {
        'srv-3': [
          {
            ip: '203.0.113.3',
            net_class: 'public',
            planes: ['bulk'],
            nic_group: 1,
            weight: 200
          }
        ]
      }
    },
    node = new Map(anydbSrvNtBuild(hosts[0], hosts, mc_net)).get('node.nt')
  expect(node).toContain('peer_listen: 192.0.2.3:9000\n')
  expect(node).toContain(
    'peer_listen_li:\n  - 192.0.2.3:9000\n  - [2001:db8::3]:9000\n  - 203.0.113.3:9000\n'
  )
  expect(node).toContain(
    'advertise_endpoint_li:\n  -\n    addr: 192.0.2.3:9000\n    net_class: public\n'
  )
  expect(node).toContain('    addr: 203.0.113.3:9000\n')
  expect(node).toContain('    addr: [2001:db8::3]:9000\n')
})

test('optional keyspace prefix and consensus cluster id render into node.nt', () => {
  const from_opts = new Map(
      anydbSrvNtBuild(hosts[0], hosts, net, 1, {
        keyspace_prefix: 'tenant_a',
        cluster_id: 7
      })
    ).get('node.nt'),
    from_net = new Map(
      anydbSrvNtBuild(hosts[0], hosts, {
        ...net,
        keyspace_prefix: 'cluster_ks',
        cluster_id: 3
      })
    ).get('node.nt')
  expect(from_opts).toContain('keyspace_prefix: tenant_a\n')
  expect(from_opts).toContain('consensus:\n  cluster_id: 7\n')
  expect(from_net).toContain('keyspace_prefix: cluster_ks\n')
  expect(from_net).toContain('  cluster_id: 3\n')
  for (const cluster_id of [0, -1, 1.5, null]) {
    expect(() =>
      anydbSrvNtBuild(hosts[0], hosts, { ...net, cluster_id })
    ).toThrow()
    expect(() =>
      anydbSrvNtBuild(hosts[0], hosts, net, 1, { cluster_id })
    ).toThrow()
  }
  for (const keyspace_prefix of ['', '   ', 'a\nb']) {
    expect(() =>
      anydbSrvNtBuild(hosts[0], hosts, { ...net, keyspace_prefix })
    ).toThrow()
    expect(() =>
      anydbSrvNtBuild(hosts[0], hosts, net, 1, { keyspace_prefix })
    ).toThrow()
  }
})

test('thousand node cluster keeps unsorted ids, witness fanout and EC defaults', () => {
  const total = 1000,
    // One deterministic permutation of the fleet, so inventory order is unsorted.
    fleet = [...Array(total).keys()]
      .map((i) => (i * 7919) % total)
      .map((i) => [
        'srv-' + String(i).padStart(4, '0'),
        '10.' + ((i >> 8) & 255) + '.' + (i & 255) + '.1',
        24,
        '',
        ''
      ]),
    big_net = { rpc_port: 9000 },
    by_name = new Map(fleet.map((h, i) => [h[0], i])),
    sorted_name_li = fleet.map((h) => h[0]).sort(),
    ip_of = (name) => fleet[by_name.get(name)][1],
    build = (i, raw_lv_cnt = 2) =>
      new Map(anydbSrvNtBuild(fleet[i], fleet, big_net, raw_lv_cnt)),
    node_nt = (i) => build(i).get('node.nt'),
    section = (nt, head, tail) =>
      (tail === undefined
        ? nt.split(head)[1]
        : nt.split(head)[1].split(tail)[0]
      )
        .replace(/\n+$/, '')
        .split('\n'),
    witness_name_li = sorted_name_li.slice(0, 5)

  expect(new Set(sorted_name_li).size).toBe(total)
  expect(witness_name_li).toHaveLength(5)

  // node_id preserves the unsorted inventory index instead of the sorted rank.
  for (const [i, want_id] of [
    [0, 1],
    [500, 501],
    [total - 1, total]
  ]) {
    expect(node_nt(i)).toContain('node_id: ' + want_id + '\n')
  }

  // ANYDB_DEFAULT_WITNESS_CNT = 5 witnesses vote; every other host is a non-voter.
  const witness_enabled_li = []
  for (let i = 0; i < total; ++i) {
    const nt = node_nt(i)
    if (nt.includes('consensus_enabled: true\n')) {
      witness_enabled_li.push(fleet[i][0])
      expect(nt).toContain('consensus:\n  cluster_id: 1\n')
    } else {
      expect(nt).toContain('consensus_enabled: false\n')
      expect(nt).not.toContain('cluster_id:')
    }
  }
  expect(witness_enabled_li.sort()).toEqual(witness_name_li)

  const sample = node_nt(500),
    sample_name = fleet[500][0],
    set_start = Math.floor(sorted_name_li.indexOf(sample_name) / 16) * 16,
    set_name_li = sorted_name_li.slice(set_start, set_start + 16)

  // ANYDB_DEFAULT_SEED_MAX = 8 sorted data-plane seeds.
  expect(section(sample, 'kv_peer_li:\n', 'obj_peer_li:\n')).toEqual(
    sorted_name_li.slice(0, 8).map((n) => '  - ' + ip_of(n) + ':9000')
  )
  // ANYDB_PROD_SET_WIDTH = 16 hosts per erasure set on the bulk plane.
  expect(set_name_li).toHaveLength(16)
  expect(section(sample, 'obj_peer_li:\n', 'consensus:\n')).toEqual(
    set_name_li.map((n) => '  - ' + ip_of(n) + ':9001')
  )
  expect(section(sample, '  consensus_peer_li:\n')).toEqual(
    witness_name_li.map(
      (n) => '    - ' + (by_name.get(n) + 1) + '@' + ip_of(n) + ':9002'
    )
  )

  // ANYDB_PROD_EC_K/M = 12/4 for single-drive and multi-drive volumes.
  const single_files = build(500, 1),
    multi_files = build(500, 4)
  expect(single_files.get('obj.nt')).toBe(
    `enabled: true
nvme_li:
  -
    path: /dev/anydb/raw
    ec_k: 12
    ec_m: 4
`
  )
  expect(multi_files.get('obj.nt')).toBe(
    `enabled: true
nvme_li:
  -
    path: /dev/anydb/raw0
    ec_k: 12
    ec_m: 4
  -
    path: /dev/anydb/raw1
    ec_k: 12
    ec_m: 4
  -
    path: /dev/anydb/raw2
    ec_k: 12
    ec_m: 4
  -
    path: /dev/anydb/raw3
    ec_k: 12
    ec_m: 4
`
  )

  for (const files of [single_files, multi_files]) {
    expect(files.get('pg.nt')).toBe(
      'enabled: true\nplain_listen: 0.0.0.0:5432\n'
    )
    expect(files.get('s3.nt')).toBe('enabled: true\nlisten: 0.0.0.0:9010\n')
    expect(files.get('valkey.nt')).toBe(
      'enabled: true\nplain_listen: 127.0.0.1:6379\n'
    )
    expect(files.get('worker.nt')).toBe('enabled: false\n')
    for (const name of ['cron.nt', 'compact.nt']) {
      expect(files.get(name)).toBe('enabled: true\n')
    }
  }
})

test('private cluster omits peer_mtls while use_public_ip or explicit peer_mtls emits tls triplet', () => {
  const privHosts = [1, 2, 3].map((i) => [
      'priv-' + i,
      '10.20.0.' + i,
      24,
      '',
      'fd00::' + i
    ]),
    privNt = new Map(
      anydbSrvNtBuild(privHosts[0], privHosts, { rpc_port: 9000 })
    ).get('node.nt'),
    forcedOff = new Map(
      anydbSrvNtBuild(hosts[0], hosts, {
        ...net,
        use_public_ip: false
      })
    ).get('node.nt'),
    customTls = new Map(
      anydbSrvNtBuild(privHosts[0], privHosts, net, 1, {
        peer_mtls: {
          peer_ca_cert: '/etc/anydb/custom/ca.pem',
          peer_cert: '/etc/anydb/custom/node.pem',
          peer_key: '/etc/anydb/custom/node.key'
        }
      })
    ).get('node.nt')

  expect(privNt).not.toContain('\ntls:\n')
  expect(forcedOff).not.toContain('\ntls:\n')
  expect(customTls).toContain(
    'tls:\n  peer_ca_cert: /etc/anydb/custom/ca.pem\n  peer_cert: /etc/anydb/custom/node.pem\n  peer_key: /etc/anydb/custom/node.key\n'
  )
  expect(() =>
    anydbSrvNtBuild(privHosts[0], privHosts, net, 1, {
      peer_mtls: {
        peer_ca_cert: 'relative/ca.pem',
        peer_cert: '/etc/anydb/node.pem',
        peer_key: '/etc/anydb/node.key'
      }
    })
  ).toThrow('absolute path')
})

test('map-shaped extra_ip_li propagates to peers in server and node configs while array-shaped stays local', () => {
  const peer_hosts = [host(1), ['srv-2', '', 24, '', '2001:db8::2'], host(3)],
    node_host = ['node-1', '192.0.2.10', 24, '', '2001:db8::10'],
    node_net = { rpc_port: 9000, compact_port: 9005, multi_channel: true },
    extra_map = {
      'srv-1': [
        { ip: '203.0.113.1', planes: ['data'], nic_group: 1, weight: 100 }
      ],
      'srv-2': [
        {
          ip: '203.0.113.2',
          planes: ['data', 'bulk', 'control'],
          nic_group: 1,
          weight: 100
        }
      ],
      'srv-3': [
        { ip: '203.0.113.3', planes: ['bulk'], nic_group: 1, weight: 100 }
      ],
      'node-1': [
        { ip: '203.0.113.10', planes: ['bulk'], nic_group: 1, weight: 100 }
      ]
    },
    srv_map_nt = new Map(
      anydbSrvNtBuild(peer_hosts[0], peer_hosts, net, 1, {
        extra_ip_li: extra_map
      })
    ).get('node.nt')

  expect(srv_map_nt).toContain('  - 203.0.113.1:9000\n')
  expect(srv_map_nt).toContain('  - 203.0.113.2:9000\n')
  expect(srv_map_nt).toContain('  - 203.0.113.2:9001\n')
  expect(srv_map_nt).toContain('  - 203.0.113.3:9001\n')
  expect(srv_map_nt).toContain('    - 2@203.0.113.2:9002\n')

  const node_map_nt = anydbNodeNtBuild(node_host, peer_hosts, node_net, {
    extra_ip_li: extra_map
  })
  expect(node_map_nt).toContain('  - 203.0.113.10:9005\n')
  expect(node_map_nt).toContain('  - 203.0.113.2:9001\n')
  expect(node_map_nt).toContain('  - 203.0.113.3:9001\n')
  expect(node_map_nt).not.toContain('  - 203.0.113.1:9001\n')

  const srv_arr_nt = new Map(
    anydbSrvNtBuild(hosts[1], hosts, net, 1, {
      extra_ip_li: [
        {
          ip: '203.0.113.99',
          planes: ['data', 'bulk', 'control'],
          nic_group: 1,
          weight: 100
        }
      ]
    })
  ).get('node.nt')
  expect(srv_arr_nt.split('203.0.113.99:9000')).toHaveLength(2)
  expect(srv_arr_nt.split('203.0.113.99:9001')).toHaveLength(2)
  expect(srv_arr_nt.split('203.0.113.99:9002')).toHaveLength(2)

  const node_arr_nt = anydbNodeNtBuild(node_host, hosts, node_net, {
    extra_ip_li: [
      { ip: '203.0.113.77', planes: ['bulk'], nic_group: 1, weight: 100 }
    ]
  })
  expect(node_arr_nt).toContain('  - 203.0.113.77:9005\n')
  expect(node_arr_nt).not.toContain('203.0.113.77:9001')
})
