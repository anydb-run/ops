import { describe, expect, test } from 'bun:test'
import {
  workerNameFromPath,
  workerPathClean,
  workerUrlLi,
  wranglerConfigResolve
} from '_/lib/worker.js'
import db_origin from 'conf/cloud/tidb/pg/ops.js'

describe('workerPathClean and workerNameFromPath', () => {
  test('normalizes single-level and multi-level paths', () => {
    expect(workerPathClean('monitor')).toBe('monitor')
    expect(workerPathClean('./cf/db/tidb/monitor/')).toBe('db/tidb/monitor')
    expect(workerNameFromPath('monitor')).toBe('monitor')
    expect(workerNameFromPath('db/tidb/monitor')).toBe('db-tidb-monitor')
  })

  test('rejects empty, traversal, and reserved paths', () => {
    expect(() => workerPathClean('')).toThrow()
    expect(() => workerPathClean('../secret')).toThrow()
    expect(() => workerPathClean('a/../b')).toThrow()
    expect(() => workerPathClean('_')).toThrow()
    expect(() => workerPathClean('_/tmpl')).toThrow()
    expect(() => workerPathClean('_/db/pg/OPS.js')).toThrow()
    expect(() => workerPathClean('_/lib/api.js')).toThrow()
    expect(() => workerPathClean('node_modules')).toThrow()
  })
})

describe('workerUrlLi', () => {
  test('prioritizes custom domains and route patterns over workers.dev', () => {
    expect(
      workerUrlLi(
        {
          name: 'monitor',
          routes: [{ pattern: 'monitor.example.com', custom_domain: true }]
        },
        '5kk'
      )
    ).toEqual(['https://monitor.example.com'])
    expect(
      workerUrlLi(
        {
          name: 'monitor',
          routes: ['https://api.example.com/v1/*', 'api.example.com/v1/*'],
          route: 'alt.example.com/*'
        },
        '5kk'
      )
    ).toEqual(['https://api.example.com/v1', 'https://alt.example.com'])
  })

  test('falls back to workers.dev when no custom route exists', () => {
    expect(workerUrlLi({ name: 'monitor' }, '5kk')).toEqual([
      'https://monitor.5kk.workers.dev'
    ])
    expect(workerUrlLi({ name: 'monitor' }, '')).toEqual([])
  })
})

describe('wranglerConfigResolve', () => {
  test('applies convention defaults and expands cron and hyperdrive shorthands', async () => {
    const calls_li = [],
      resolved = await wranglerConfigResolve(
        'db/monitor',
        {
          cron: '*/5 * * * *',
          hyperdrive: 'cloud/tidb/pg/ops'
        },
        async (binding, name, conf) => {
          calls_li.push([binding, name, conf])
          return 'hd-1'
        }
      )
    expect(resolved).toEqual({
      name: 'db-monitor',
      main: 'src/index.js',
      compatibility_date: '2026-12-21',
      compatibility_flags: ['nodejs_compat'],
      triggers: { crons: ['*/5 * * * *'] },
      hyperdrive: [{ binding: 'HYPERDRIVE', id: 'hd-1' }]
    })
    expect(calls_li).toEqual([
      ['HYPERDRIVE', 'db-monitor-pg', 'cloud/tidb/pg/ops']
    ])
  })

  test('supports array shorthands, explicit overrides, and fixed hyperdrive ids', async () => {
    const cfg = {
        name: 'custom-w',
        cron: ['0 * * * *', '30 * * * *'],
        hyperdrive: [
          { binding: 'PG_LOG', conf: 'cloud/tidb/pg/log' },
          { binding: 'EXISTING', id: 'hd-fixed' }
        ]
      },
      calls_li = [],
      resolved = await wranglerConfigResolve(
        'monitor',
        cfg,
        async (binding, name, conf) => {
          calls_li.push([binding, name, conf])
          return 'hd-log'
        }
      )
    expect(resolved.name).toBe('custom-w')
    expect(resolved.triggers).toEqual({ crons: ['0 * * * *', '30 * * * *'] })
    expect(resolved.cron).toBeUndefined()
    expect(resolved.hyperdrive).toEqual([
      { binding: 'PG_LOG', id: 'hd-log' },
      { binding: 'EXISTING', id: 'hd-fixed' }
    ])
    expect(calls_li).toEqual([
      ['PG_LOG', 'custom-w-pg_log', 'cloud/tidb/pg/log']
    ])
    expect(cfg.hyperdrive[0].conf).toBe('cloud/tidb/pg/log')
  })
})

describe('db config export default', () => {
  test('exports ready-to-use Hyperdrive origin object without parsing', () => {
    expect(db_origin.scheme).toBe('postgres')
    expect(typeof db_origin.host).toBe('string')
    expect(db_origin.port).toBe(5432)
    expect(db_origin.database).toBe('ops')
    expect(typeof db_origin.user).toBe('string')
    expect(typeof db_origin.password).toBe('string')
  })
})
