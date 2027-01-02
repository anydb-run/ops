import { describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SOFT_ANYDB_MAIL, softNameLi } from '../lib/nix/SOFT.js'
import {
  binDeploy,
  deployPlanBuild,
  remoteBuildCmd,
  remoteReloadCmd,
  softHostLi
} from '../soft/lib/deploy.js'

describe('soft binary hot-swap deployment helpers', () => {
  test('maps SOFT_ANYDB_MAIL to the anydb/mail nix role', () => {
    expect(softNameLi([SOFT_ANYDB_MAIL])).toEqual(['anydb/mail'])
  })

  test('filters hosts enabling target grouped soft service', () => {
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
      softHostLi('anydb/compact', host_li, conf_map).map((h) => h.name)
    ).toEqual(['cmp-a'])
    expect(
      softHostLi('anydb/srv', host_li, conf_map).map((h) => h.name)
    ).toEqual(['srv-a'])
  })

  test('builds graceful reload and atomic build commands', () => {
    const reload = remoteReloadCmd('anydb-compactd', 'reload')
    expect(reload).toContain("systemctl reload 'anydb-compactd'")
    expect(reload).toContain("systemctl is-active --quiet 'anydb-compactd'")
    expect(() => remoteReloadCmd('anydb-compactd', 'stop')).toThrow(
      'Invalid action: stop'
    )

    const build = remoteBuildCmd({
      src_dir: '/root/rs/any/anydb',
      pkg: 'anydb_compact',
      bin: 'anydb-compactd',
      user: 'anydb',
      features: 'role-compact'
    })
    expect(build).toContain("cargo build --release -p 'anydb_compact'")
    expect(build).toContain("-o 'anydb' -g 'anydb'")
    expect(build).toContain("--features 'role-compact'")
    expect(build).toContain(
      "mv -f '/opt/bin/anydb-compactd.new' '/opt/bin/anydb-compactd'"
    )
  })

  test('soft/anydb wrappers target standalone crates without stale role-compact feature', async () => {
    const ops_root = join(import.meta.dirname, '..'),
      [compact_sh, srv_sh] = await Promise.all([
        readFile(join(ops_root, 'soft/anydb/compact.sh'), 'utf8'),
        readFile(join(ops_root, 'soft/anydb/srv.sh'), 'utf8')
      ])
    expect(compact_sh).toContain('--pkg anydb_compact')
    expect(compact_sh).not.toContain('role-compact')
    expect(srv_sh).toContain('--pkg anydb_srv')
    expect(srv_sh).not.toContain('--features')

    const compact_dry = Bun.spawnSync(
        ['bash', 'soft/anydb/compact.sh', '--src', '/tmp/anydb', '--dry-run'],
        { cwd: ops_root }
      ),
      compact_plan = JSON.parse(compact_dry.stdout.toString())
    expect(compact_dry.exitCode).toBe(0)
    expect(compact_plan.length).toBeGreaterThan(0)
    expect(compact_plan[0].pkg).toBe('anydb_compact')
    expect(compact_plan[0].features).toBe('')
    expect(compact_plan[0].build_cmd).not.toContain('--features')

    const srv_dry = Bun.spawnSync(
        ['bash', 'soft/anydb/srv.sh', '--src', '/tmp/anydb', '--dry-run'],
        { cwd: ops_root }
      ),
      srv_plan = JSON.parse(srv_dry.stdout.toString())
    expect(srv_dry.exitCode).toBe(0)
    expect(srv_plan.length).toBeGreaterThan(0)
    expect(srv_plan[0].pkg).toBe('anydb_srv')
    expect(srv_plan[0].features).toBe('')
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
    expect(plan_li[0].name).toBe('n1')
    expect(plan_li[0].ip).not.toStartWith('10.88.')
    expect(plan_li[0].unit).toBe('anydb-compactd')
    expect(plan_li[0].user).toBe('anydb')
    expect(plan_li[0].mode).toBe('upload')
    expect(plan_li[0].action).toBe('reload')

    const srv_plan = deployPlanBuild({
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
      ]
    })
    expect(srv_plan[0].ip).toBe('198.51.100.1')
    expect(srv_plan[1].ip).toBe('2001:db8::5')
    expect(srv_plan[0].mode).toBe('remote-build')
    expect(srv_plan[0].build_cmd).toContain('--release')

    const ws_plan = deployPlanBuild({
      srv: 'anydb/srv',
      host_li: [
        {
          name: 'srv-ws-v4',
          ipv4: '   ',
          ipv6: ' 2001:db8::6 ',
          port: 22,
          system: 'x86_64-linux'
        }
      ]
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
      expect(() =>
        deployPlanBuild({
          srv: 'anydb/compact',
          local_bin: '/tmp/anydb-compactd',
          host_li: [bad_host]
        })
      ).toThrow('Missing deploy IP for host: ' + bad_host.name)
    }
  })

  test('binDeploy brackets IPv6 for rsync upload and unbrackets for ssh reload/build', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'soft-deploy-ipv6-')),
      key_path = join(dir, 'id_ed25519'),
      shell_calls = []
    globalThis.__opsTestSoftDeployCalls = shell_calls
    try {
      await writeFile(key_path, 'dummy-key')
      const built = await Bun.build({
          entrypoints: [import.meta.dirname + '/../soft/lib/deploy.js'],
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
                build.onLoad(
                  { filter: /.*/, namespace: 'stub' },
                  ({ path }) => {
                    if (path === 'lib/zx.js') {
                      return {
                        contents: [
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
                    if (path.endsWith('/gen.js')) {
                      return {
                        contents:
                          'export const VPS_SOFT=0,vpsConfMapLoad=async()=>new Map()',
                        loader: 'js'
                      }
                    }
                    return {
                      contents: 'export const hostGenObjLi=()=>[]',
                      loader: 'js'
                    }
                  }
                )
              }
            }
          ]
        }),
        { binDeploy: runBinDeploy } = await import(
          'data:text/javascript;base64,' +
            Buffer.from(await built.outputs[0].arrayBuffer()).toString('base64')
        ),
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
