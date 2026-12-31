import { describe, expect, test } from 'bun:test'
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
        }
      ]
    })
    expect(srv_plan[0].ip).toBe('198.51.100.1')
    expect(srv_plan[0].mode).toBe('remote-build')
    expect(srv_plan[0].build_cmd).toContain('--release')
  })
})
