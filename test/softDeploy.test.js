import { describe, expect, test } from 'bun:test'
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { SOFT_ANYDB_MAIL, softNameLi } from '../lib/nix/SOFT.js'

const OPS_ROOT = join(import.meta.dirname, '..')

const loadSoftDeploy = async ({ zxImpl, genImpl, hostImpl, pathImpl } = {}) => {
  const built = await Bun.build({
    entrypoints: [join(OPS_ROOT, 'soft/lib/deploy.js')],
    target: 'bun',
    plugins: [
      {
        name: 'offline-soft-deploy',
        setup(build) {
          build.onResolve(
            {
              filter:
                /^(lib\/zx\.js|\.\.\/\.\.\/nix\/lib\/gen\.js|\.\.\/\.\.\/nix\/lib\/host\.js|\.\/path\.js)$/
            },
            ({ path }) => ({ path, namespace: 'stub' })
          )
          build.onLoad({ filter: /.*/, namespace: 'stub' }, ({ path }) => {
            if (path === 'lib/zx.js') {
              return {
                contents:
                  zxImpl ??
                  'export default () => { throw new Error("unexpected shell call") }',
                loader: 'js'
              }
            }
            if (path === './path.js') {
              return {
                contents: pathImpl ?? 'export const SSH_KEY = ""',
                loader: 'js'
              }
            }
            if (path.endsWith('/gen.js')) {
              return {
                contents:
                  genImpl ??
                  'export const VPS_SOFT=0,vpsConfMapLoad=async()=>new Map()',
                loader: 'js'
              }
            }
            return {
              contents: hostImpl ?? 'export const hostGenObjLi=()=>[]',
              loader: 'js'
            }
          })
        }
      }
    ]
  })
  return import(
    'data:text/javascript;base64,' +
      Buffer.from(await built.outputs[0].arrayBuffer()).toString('base64')
  )
}

const { binDeploy } = await loadSoftDeploy({
  genImpl: [
    'export const VPS_SOFT = 0',
    'export const vpsConfMapLoad = async () => new Map([',
    '  ["srv-a", [["anydb/srv"]]],',
    '  ["cmp-a", [["anydb/compact"]]]',
    '])'
  ].join('\n'),
  hostImpl: [
    'export const hostGenObjLi = () => [',
    '  { name: "srv-a", ipv4: "198.51.100.1", ipv6: "2001:db8::1", port: 22, system: "x86_64-linux" },',
    '  { name: "cmp-a", ipv4: "203.0.113.2", ipv6: "2001:db8::2", port: 22, system: "aarch64-linux" }',
    ']'
  ].join('\n')
})

const setupWrapperFixture = async (root) => {
  const copy = async (rel) => {
    const dest = join(root, rel)
    await mkdir(dirname(dest), { recursive: true })
    await copyFile(join(OPS_ROOT, rel), dest)
  }
  for (const rel of [
    'soft/anydb/compact.sh',
    'soft/anydb/srv.sh',
    'soft/deploy.js',
    'soft/lib/deploy.js',
    'nix/lib/gen.js',
    'nix/lib/host.js',
    'nix/lib/path.js',
    'nix/lib/hash.js',
    'nix/lib/ssh.js',
    'nix/lib/disk/plan.js',
    'lib/host/flat.js',
    'lib/net/easytier.js',
    'lib/net/sshMesh.js',
    'lib/nix/SOFT.js',
    'lib/nix/DISK.js',
    'lib/zx.js'
  ]) {
    await copy(rel)
  }
  await mkdir(join(root, 'node_modules'), { recursive: true })
  for (const entry of await readdir(join(OPS_ROOT, 'node_modules'))) {
    if (entry === 'conf' || entry === 'lib') continue
    await symlink(
      join(OPS_ROOT, 'node_modules', entry),
      join(root, 'node_modules', entry)
    )
  }
  await symlink(join(root, 'lib'), join(root, 'node_modules/lib'))
  await symlink(join(root, 'conf'), join(root, 'node_modules/conf'))
  await mkdir(join(root, 'conf/net'), { recursive: true })
  await mkdir(join(root, 'conf/os'), { recursive: true })
  await mkdir(join(root, 'conf/vps'), { recursive: true })
  await writeFile(
    join(root, 'conf/HOST.js'),
    [
      "import hostFlat, { ARCH_ARM64, ARCH_X64, VIRT_KVM } from 'lib/host/flat.js'",
      'export default hostFlat([',
      "  [[ARCH_X64, VIRT_KVM], 24, 64, 'fe80::1', [['198.51.100.254', [['srv-a', '198.51.100.11', '2001:db8::11']]]]],",
      "  [[ARCH_ARM64, VIRT_KVM], 24, 64, 'fe80::1', [['203.0.113.254', [['cmp-a', '203.0.113.12', '2001:db8::12']]]]]",
      '])'
    ].join('\n')
  )
  await writeFile(
    join(root, 'conf/net/easytier.js'),
    "export default ['', '', 16, 11010, [[1, [['srv-a', '10.88.1.1', 1], ['cmp-a', '10.88.0.3', 1]]]]]\n"
  )
  await writeFile(
    join(root, 'conf/os/SYS.js'),
    "export const DNS_V4_LI = [], DNS_V6_LI = [], LOCALE = 'en_US.UTF-8', NTP_NTS_LI = [], TIMEZONE = 'UTC'\n"
  )
  await writeFile(
    join(root, 'conf/vps/fixture.js'),
    [
      "import { SOFT_ANYDB_COMPACT, SOFT_ANYDB_SRV, SOFT_BASE_LI } from 'lib/nix/SOFT.js'",
      "import { DISK_RAW_CNT, DISK_RAW_SIZE } from 'lib/nix/DISK.js'",
      'export default [',
      "  { name: 'srv-a', soft: [...SOFT_BASE_LI, SOFT_ANYDB_SRV], disk: [[DISK_RAW_SIZE, '25G'], [DISK_RAW_CNT, 2]] },",
      "  { name: 'cmp-a', soft: [...SOFT_BASE_LI, SOFT_ANYDB_COMPACT] }",
      ']'
    ].join('\n')
  )
}

describe('soft binary hot-swap deployment helpers', () => {
  test('maps SOFT_ANYDB_MAIL to the anydb/mail nix role', () => {
    expect(softNameLi([SOFT_ANYDB_MAIL])).toEqual(['anydb/mail'])
  })

  test('filters hosts enabling target grouped soft service', async () => {
    const host_li = [
        {
          name: 'srv-a',
          ipv4: '198.51.100.1',
          port: 22,
          system: 'x86_64-linux'
        },
        {
          name: 'cmp-a',
          ipv4: '198.51.100.2',
          port: 22,
          system: 'aarch64-linux'
        }
      ],
      conf_map = new Map([
        ['srv-a', ['easytier', 'anydb/srv']],
        ['cmp-a', ['easytier', 'anydb/compact']]
      ])
    expect(
      (
        await binDeploy({
          srv: 'anydb/compact',
          local_bin: '/tmp/anydb-compactd',
          host_li,
          conf_map,
          dry_run: true
        })
      ).map((h) => h.name)
    ).toEqual(['cmp-a'])
    expect(
      (
        await binDeploy({
          srv: 'anydb/srv',
          local_bin: '/tmp/anydbd',
          host_li,
          conf_map,
          dry_run: true
        })
      ).map((h) => h.name)
    ).toEqual(['srv-a'])
  })

  test('builds graceful reload and atomic build commands', async () => {
    const host_li = [
        {
          name: 'cmp-a',
          ipv4: '198.51.100.2',
          port: 22,
          system: 'aarch64-linux'
        }
      ],
      conf_map = new Map([['cmp-a', ['anydb/compact']]]),
      [step] = await binDeploy({
        srv: 'anydb/compact',
        unit: 'anydb-compactd',
        bin: 'anydb-compactd',
        user: 'anydb',
        pkg: 'anydb_compact',
        src: '/root/rs/any/anydb',
        features: 'quic-mtls',
        action: 'reload',
        host_li,
        conf_map,
        dry_run: true
      })
    expect(step.reload_cmd).toContain("systemctl reload 'anydb-compactd'")
    expect(step.reload_cmd).toContain(
      "systemctl is-active --quiet 'anydb-compactd'"
    )
    await expect(
      binDeploy({
        srv: 'anydb/compact',
        unit: 'anydb-compactd',
        action: 'stop',
        host_li,
        conf_map,
        dry_run: true
      })
    ).rejects.toThrow('Invalid action: stop')

    expect(step.build_cmd).toContain("cargo build --release -p 'anydb_compact'")
    expect(step.build_cmd).toContain("-o 'anydb' -g 'anydb'")
    expect(step.build_cmd).toContain("--features 'quic-mtls'")
    expect(step.build_cmd).toContain(
      "mv -f '/opt/bin/anydb-compactd.new' '/opt/bin/anydb-compactd'"
    )
  })

  test('soft/anydb wrappers target standalone crates without --features flags in isolated fixture', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'soft-deploy-cli-'))
    try {
      await setupWrapperFixture(dir)
      const [compact_sh, srv_sh] = await Promise.all([
        readFile(join(OPS_ROOT, 'soft/anydb/compact.sh'), 'utf8'),
        readFile(join(OPS_ROOT, 'soft/anydb/srv.sh'), 'utf8')
      ])
      expect(compact_sh).toContain('--pkg anydb_compact')
      expect(compact_sh).not.toContain('role-compact')
      expect(compact_sh).not.toContain('--features')
      expect(srv_sh).toContain('--pkg anydb_srv')
      expect(srv_sh).not.toContain('--features')

      const compact_dry = Bun.spawnSync(
        ['bash', 'soft/anydb/compact.sh', '--src', '/tmp/anydb', '--dry-run'],
        { cwd: dir }
      )
      expect(compact_dry.exitCode, compact_dry.stderr.toString()).toBe(0)
      const compact_plan = JSON.parse(compact_dry.stdout.toString())
      expect(compact_plan.length).toBe(1)
      expect(compact_plan[0].name).toBe('cmp-a')
      expect(compact_plan[0].ip).toBe('203.0.113.12')
      expect(compact_plan[0].pkg).toBe('anydb_compact')
      expect(compact_plan[0].features).toBe('')
      expect(compact_plan[0].build_cmd).toContain(
        "cargo build --release -p 'anydb_compact'"
      )
      expect(compact_plan[0].build_cmd).not.toContain('--features')

      const srv_dry = Bun.spawnSync(
        ['bash', 'soft/anydb/srv.sh', '--src', '/tmp/anydb', '--dry-run'],
        { cwd: dir }
      )
      expect(srv_dry.exitCode, srv_dry.stderr.toString()).toBe(0)
      const srv_plan = JSON.parse(srv_dry.stdout.toString())
      expect(srv_plan.length).toBe(1)
      expect(srv_plan[0].name).toBe('srv-a')
      expect(srv_plan[0].ip).toBe('198.51.100.11')
      expect(srv_plan[0].pkg).toBe('anydb_srv')
      expect(srv_plan[0].features).toBe('')
      expect(srv_plan[0].build_cmd).toContain(
        "cargo build --release -p 'anydb_srv'"
      )
      expect(srv_plan[0].build_cmd).not.toContain('--features')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('supports dry-run plan generation over public IP without EasyTier', async () => {
    const plan_li = await binDeploy({
      srv: 'anydb/compact',
      unit: 'anydb-compactd',
      bin: 'anydb-compactd',
      user: 'anydb',
      pkg: 'anydb_compact',
      local_bin: '/tmp/anydb-compactd',
      dry_run: true
    })
    expect(plan_li.length).toBe(1)
    expect(plan_li[0].name).toBe('cmp-a')
    expect(plan_li[0].ip).not.toStartWith('10.88.')
    expect(plan_li[0].unit).toBe('anydb-compactd')
    expect(plan_li[0].user).toBe('anydb')
    expect(plan_li[0].mode).toBe('upload')
    expect(plan_li[0].action).toBe('reload')

    const srv_plan = await binDeploy({
      srv: 'anydb/srv',
      unit: 'anydbd',
      bin: 'anydbd',
      user: 'anydb',
      pkg: 'anydb_srv',
      src: '/root/rs/any/anydb',
      host_li: [
        {
          name: 'srv-a',
          ipv4: '198.51.100.1',
          port: 22,
          system: 'x86_64-linux'
        },
        {
          name: 'srv-v6',
          ipv4: '',
          ipv6: '2001:db8::5',
          port: 2222,
          system: 'x86_64-linux'
        }
      ],
      conf_map: new Map([
        ['srv-a', ['anydb/srv']],
        ['srv-v6', ['anydb/srv']]
      ]),
      dry_run: true
    })
    expect(srv_plan[0].ip).toBe('198.51.100.1')
    expect(srv_plan[1].ip).toBe('2001:db8::5')
    expect(srv_plan[0].mode).toBe('remote-build')
    expect(srv_plan[0].build_cmd).toContain('--release')

    const ws_plan = await binDeploy({
      srv: 'anydb/srv',
      host_li: [
        {
          name: 'srv-ws-v4',
          ipv4: '   ',
          ipv6: ' 2001:db8::6 ',
          port: 22,
          system: 'x86_64-linux'
        }
      ],
      conf_map: new Map([['srv-ws-v4', ['anydb/srv']]]),
      dry_run: true
    })
    expect(ws_plan[0].ip).toBe('2001:db8::6')

    for (const bad_host of [
      {
        name: 'empty-host',
        ipv4: '',
        ipv6: '',
        port: 22,
        system: 'x86_64-linux'
      },
      {
        name: 'blank-host',
        ipv4: '   ',
        ipv6: '\t\n',
        port: 22,
        system: 'x86_64-linux'
      },
      {
        name: 'missing-host',
        port: 22,
        system: 'x86_64-linux'
      }
    ]) {
      await expect(
        binDeploy({
          srv: 'anydb/compact',
          local_bin: '/tmp/anydb-compactd',
          host_li: [bad_host],
          conf_map: new Map([[bad_host.name, ['anydb/compact']]]),
          dry_run: true
        })
      ).rejects.toThrow('Missing deploy IP for host: ' + bad_host.name)
    }
  })

  test('binDeploy brackets IPv6 for rsync upload and unbrackets for ssh reload/build', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'soft-deploy-ipv6-')),
      key_path = join(dir, 'id_ed25519'),
      shell_calls = []
    globalThis.__opsTestSoftDeployCalls = shell_calls
    try {
      await writeFile(key_path, 'dummy-key')
      const { binDeploy: runBinDeploy } = await loadSoftDeploy({
          zxImpl: [
            'const zx = (strings, ...values) => {',
            '  const call = { strings: [...strings], values, stdin: "" }',
            '  globalThis.__opsTestSoftDeployCalls.push(call)',
            '  const proc = Promise.resolve({ exitCode: 0, stdout: "", stderr: "" })',
            '  proc.quiet = () => proc',
            '  proc.nothrow = () => proc',
            '  proc.stdin = { write: (s) => { call.stdin += s }, end: () => {} }',
            '  return proc',
            '}',
            'export default zx'
          ].join('\n'),
          pathImpl: 'export const SSH_KEY = ' + JSON.stringify(key_path)
        }),
        host_li = [
          {
            name: 'v6-only',
            ipv4: '',
            ipv6: '2001:db8::5',
            port: 2222,
            system: 'x86_64-linux'
          }
        ],
        conf_map = new Map([['v6-only', ['anydb/compact']]])

      await runBinDeploy({
        srv: 'anydb/compact',
        unit: 'anydb-compactd',
        bin: 'anydb-compactd',
        user: 'anydb',
        pkg: 'anydb_compact',
        local_bin: '/tmp/anydb-compactd',
        host_li,
        conf_map
      })

      expect(shell_calls.map((c) => [c.strings[0], c.values.at(-1)])).toEqual([
        [
          'rsync -avz --delay-updates --chmod=0755 --chown=',
          'root@[2001:db8::5]:/opt/bin/anydb-compactd'
        ],
        ['ssh -p ', 'root@2001:db8::5']
      ])

      shell_calls.length = 0
      await runBinDeploy({
        srv: 'anydb/compact',
        unit: 'anydb-compactd',
        bin: 'anydb-compactd',
        user: 'anydb',
        pkg: 'anydb_compact',
        src: '/root/rs/any/anydb',
        host_li,
        conf_map
      })

      expect(shell_calls.map((c) => [c.strings[0], c.values.at(-1)])).toEqual([
        ['ssh -p ', 'root@2001:db8::5'],
        ['ssh -p ', 'root@2001:db8::5']
      ])

      shell_calls.length = 0
      for (const bad_host of [
        {
          name: 'empty-host',
          ipv4: '',
          ipv6: '',
          port: 22,
          system: 'x86_64-linux'
        },
        {
          name: 'blank-host',
          ipv4: '   ',
          ipv6: '  ',
          port: 22,
          system: 'x86_64-linux'
        }
      ]) {
        await expect(
          runBinDeploy({
            srv: 'anydb/compact',
            unit: 'anydb-compactd',
            bin: 'anydb-compactd',
            user: 'anydb',
            pkg: 'anydb_compact',
            local_bin: '/tmp/anydb-compactd',
            host_li: [
              {
                name: 'valid-host',
                ipv4: '198.51.100.1',
                port: 22,
                system: 'x86_64-linux'
              },
              bad_host
            ],
            conf_map: new Map([
              ['valid-host', ['anydb/compact']],
              [bad_host.name, ['anydb/compact']]
            ])
          })
        ).rejects.toThrow('Missing deploy IP for host: ' + bad_host.name)
      }
      expect(shell_calls).toEqual([])
    } finally {
      delete globalThis.__opsTestSoftDeployCalls
      await rm(dir, { recursive: true, force: true })
    }
  })
})
