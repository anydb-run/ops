import { expect, test } from 'bun:test'
import { join } from 'node:path'
import {
  contaboConfPath,
  contaboPtrApply,
  contaboPtrList,
  ipCanonical,
  ptrPlanBuild
} from '../tool/dns/ptr.js'

const OPS_ROOT = join(import.meta.dirname, '..')

test('ipCanonical normalizes compressed, expanded, and IPv4-embedded IPv6', () => {
  expect(ipCanonical('198.51.100.11')).toBe('198.51.100.11')
  expect(ipCanonical('2001:db8:2288:4651::1')).toBe(
    '2001:db8:2288:4651:0:0:0:1'
  )
  expect(ipCanonical('2001:0DB8:2288:4651:0000:0000:0000:0001')).toBe(
    '2001:db8:2288:4651:0:0:0:1'
  )
  expect(ipCanonical('::ffff:192.0.2.1')).toBe('0:0:0:0:0:ffff:c000:201')
  expect(ipCanonical('::ffff:198.51.100.1')).toBe('0:0:0:0:0:ffff:c633:6401')
  expect(ipCanonical('0:0:0:0:0:ffff:198.51.100.1')).toBe(
    '0:0:0:0:0:ffff:c633:6401'
  )
  expect(ipCanonical('::192.0.2.1')).toBe('0:0:0:0:0:0:c000:201')
  expect(ipCanonical('64:ff9b::192.0.2.33')).toBe('64:ff9b:0:0:0:0:c000:221')
})

test('ptrPlanBuild emits update, create, and noop accurately and rejects invalid TTL', () => {
  const current = [
      { ip: '198.51.100.11', ptr: 'smtp.example.org', ttl: 86400 },
      { ip: '2001:db8:2288:4651:0:0:0:1', ptr: 'mx1.anydb.run', ttl: 3600 },
      { ip: '0:0:0:0:0:ffff:c633:6401', ptr: 'mx1.anydb.run', ttl: 3600 }
    ],
    target = [
      ['198.51.100.11', 'mx1.anydb.run'],
      ['2001:db8:2288:4651::1', 'mx1.anydb.run'],
      ['::ffff:198.51.100.1', 'mx1.anydb.run'],
      ['198.51.100.22', 'mx2.anydb.run']
    ],
    plan = ptrPlanBuild(current, target, 3600)

  expect(plan.map((item) => [item.action, item.ip, item.ptr])).toEqual([
    ['update', '198.51.100.11', 'mx1.anydb.run'],
    ['noop', '2001:db8:2288:4651::1', 'mx1.anydb.run'],
    ['noop', '::ffff:198.51.100.1', 'mx1.anydb.run'],
    ['create', '198.51.100.22', 'mx2.anydb.run']
  ])

  for (const bad_ttl of [0, -1, 1.5, Number.NaN]) {
    expect(() => ptrPlanBuild(current, target, bad_ttl)).toThrow(
      'Invalid DNS TTL'
    )
  }

  for (const cli_ttl of ['0', '-5', '1.5', 'abc']) {
    const proc = Bun.spawnSync(
      [
        process.execPath,
        '--no-env-file',
        'tool/dns/ptr.js',
        'sync',
        '--ttl',
        cli_ttl
      ],
      { cwd: OPS_ROOT, env: { PATH: process.env.PATH ?? '' } }
    )
    expect(proc.exitCode).not.toBe(0)
    expect(proc.stderr.toString()).toContain('Invalid --ttl')
  }
})

test('contaboPtrApply sends PUT for update and POST for create', async () => {
  const calls = [],
    fakeFetch = async (url, opt) => {
      calls.push([opt.method, url, JSON.parse(opt.body)])
      return new Response('{}', { status: 200 })
    },
    done = await contaboPtrApply(
      'tok',
      [
        {
          action: 'noop',
          ip: '198.51.100.99',
          apiIp: '198.51.100.99',
          ptr: 'a.example.org',
          ttl: 3600
        },
        {
          action: 'update',
          ip: '198.51.100.11',
          apiIp: '198.51.100.11',
          ptr: 'mx1.anydb.run',
          ttl: 3600
        },
        {
          action: 'create',
          ip: '2001:db8:2288:4651::1',
          apiIp: '2001:db8:2288:4651::1',
          ptr: 'mx1.anydb.run',
          ttl: 3600
        }
      ],
      fakeFetch
    )

  expect(done.length).toBe(2)
  expect(calls).toEqual([
    [
      'PUT',
      'https://api.contabo.com/v1/dns/ptrs/198.51.100.11',
      { ptr: 'mx1.anydb.run', ttl: 3600 }
    ],
    [
      'POST',
      'https://api.contabo.com/v1/dns/ptrs',
      { ip: '2001:db8:2288:4651::1', ptr: 'mx1.anydb.run', ttl: 3600 }
    ]
  ])
})

test('contaboPtrList paginates 120 records, retries GET/PUT with redacted errors, skips POST retry, and blocks traversal', async () => {
  const page1 = Array.from({ length: 100 }, (_, i) => ({
      ip: '192.0.2.' + String(i + 1),
      ptr: 'n' + String(i + 1) + '.example.test',
      ttl: 3600
    })),
    page2 = Array.from({ length: 20 }, (_, i) => ({
      ip: '198.51.100.' + String(i + 1),
      ptr: i === 19 ? 'old.example.test' : 'mx2.anydb.run',
      ttl: 3600
    })),
    waits = []
  let p1_calls = 0,
    cancelled = 0
  const cur_li = await contaboPtrList(
    'tok',
    async (url) => {
      const qs = new URL(url).searchParams,
        page = Number(qs.get('page'))
      if (page === 1) {
        p1_calls += 1
        if (p1_calls === 1) {
          return {
            ok: false,
            status: 429,
            headers: new Headers({ 'retry-after': '1' }),
            body: {
              cancel: async () => {
                cancelled += 1
              }
            }
          }
        }
        return new Response(
          JSON.stringify({
            data: page1,
            _pagination: { totalPages: 2, totalElements: 120 }
          }),
          { status: 200 }
        )
      }
      if (page === 2) {
        return new Response(
          JSON.stringify({
            data: page2,
            _pagination: { totalPages: 2, totalElements: 120 }
          }),
          { status: 200 }
        )
      }
      throw Error('unexpected page ' + page)
    },
    async (ms) => waits.push(ms)
  )
  expect(cur_li.length).toBe(120)
  expect(waits).toEqual([1000])
  expect(cancelled).toBe(1)

  const plan = ptrPlanBuild(cur_li, [
    ['198.51.100.1', 'mx2.anydb.run'],
    ['198.51.100.20', 'mx3.anydb.run']
  ])
  expect(plan.map((p) => [p.action, p.ip, p.ptr])).toEqual([
    ['noop', '198.51.100.1', 'mx2.anydb.run'],
    ['update', '198.51.100.20', 'mx3.anydb.run']
  ])

  // POST create does not retry and error message omits upstream body secret
  let post_calls = 0
  await expect(
    contaboPtrApply(
      'tok',
      [
        {
          action: 'create',
          ip: '203.0.113.5',
          apiIp: '203.0.113.5',
          ptr: 'mx1.anydb.run',
          ttl: 3600
        }
      ],
      async () => {
        post_calls += 1
        return new Response('SECRET-UPSTREAM-DETAIL', { status: 503 })
      },
      async () => {}
    )
  ).rejects.toThrow(/^Contabo PTR create 203\.0\.113\.5 failed: HTTP 503$/)
  expect(post_calls).toBe(1)

  // Path traversal rejected in --contabo-conf
  expect(contaboConfPath('jssite.js')).toBe('jssite.js')
  for (const bad of [
    '../secret.js',
    'a/../../secret.js',
    '/etc/passwd',
    '..\\secret.js',
    'bad\nconf.js'
  ]) {
    expect(() => contaboConfPath(bad)).toThrow('Invalid --contabo-conf path')
  }
})
