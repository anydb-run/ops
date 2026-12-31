import { describe, expect, test } from 'bun:test'
import { syncDue } from '../cf/ops/src/cert/saas.js'
import setup from './certDb.js'
import api from 'lib/cloud/cloudflare/api.js'
import { CDN_CLEAN, CDN_SYNC } from 'lib/cdn/provider.js'
import { open as cdn } from 'lib/cloud/aliyun/cdn.js'
import { open as esa } from 'lib/cloud/aliyun/esa.js'
import { open as saas } from 'lib/cloud/cloudflare/saas.js'

const domain = 'example.org',
  min = 100,
  row = {
    id: 'host',
    hostname: domain,
    status: 'active',
    ssl: {
      status: 'active',
      method: 'http',
      certificates: [
        { expires_on: '2030-01-02T00:00:00Z' },
        { expires_on: '2030-01-01T00:00:00Z' }
      ]
    }
  },
  fail = () => {
    throw Error('unexpected request')
  }

test('only providers owning uploads expose cleanup', () => {
  for (const open of [cdn, esa, saas]) {
    const service = open('id', 'key')
    expect(service[CDN_SYNC]).toBeFunction()
    if (open === saas) expect(service[CDN_CLEAN]).toBeUndefined()
    else expect(service[CDN_CLEAN]).toBeFunction()
  }
})

test('active managed certificates are read only and use the earliest expiry', async () => {
  const service = saas((path, method) => (method ? fail() : [row]))
  const [counts, state] = await service[CDN_SYNC]({ domain, min })
  expect(counts).toEqual([0, 0, 1])
  expect(state).toEqual([
    'host',
    'active',
    'active',
    Date.UTC(2030, 0, 1) / 60000,
    Date.UTC(2030, 0, 1) / 60000 - 9 * 1440,
    null
  ])
  expect(service[CDN_CLEAN]).toBeUndefined()
})

test('validation retry is rate limited per hostname and carries no PEM', async () => {
  const writes = [],
    service = saas((path, method, data) => {
      if (method) {
        writes.push([path, method, data])
        return
      }
      return [{ ...row, ssl: { method: 'http', status: 'pending_validation' } }]
    })
  const [, state] = await service[CDN_SYNC]({ domain, min })
  await service[CDN_SYNC]({
    domain,
    min: min + 5,
    previous: state[0],
    last: state[5]
  })
  expect(writes).toEqual([
    ['custom_hostnames/host', 'PATCH', { ssl: { type: 'dv', method: 'http' } }]
  ])
})

test('intermediate issuing status preserves the last validation attempt', async () => {
  const service = saas((_, method) => {
    if (method) fail()
    return [{ ...row, ssl: { method: 'http', status: 'pending_issuance' } }]
  })
  const [, state] = await service[CDN_SYNC]({
    domain,
    min,
    previous: 'host',
    last: 90
  })
  expect(state[5]).toBe(90)
})

test('the Worker uses Global API headers only on Cloudflare and rejects redirects', async () => {
  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = async (url, init) => {
    ++calls
    expect(url).toBe(
      'https://api.cloudflare.com/client/v4/zones/test/custom_hostnames'
    )
    expect(init.redirect).toBe('manual')
    expect(init.headers).toEqual({
      'X-Auth-Email': 'ops@example.org',
      'X-Auth-Key': 'fake'
    })
    return Response.redirect('https://example.org')
  }
  try {
    await expect(
      api(['ops@example.org', 'fake'], '/zones/test/custom_hostnames')
    ).rejects.toMatchObject({ status: 302 })
    expect(calls).toBe(1)
  } finally {
    globalThis.fetch = original
  }
})

test('managed certificates use the actual validity interval and bounded lead time', async () => {
  const start = Date.UTC(2026, 0, 1) / 60000,
    day = 1440,
    iso = (m) => new Date(m * 60000).toISOString()
  for (const [days, lead] of [
    [7, 1],
    [10, 1],
    [30, 3],
    [90, 9],
    [100, 10],
    [365, 10]
  ]) {
    const expiry = start + days * day,
      trigger = expiry - lead * day,
      service = saas(() => [
        {
          ...row,
          ssl: {
            ...row.ssl,
            certificates: [{ not_before: iso(start), expires_on: iso(expiry) }]
          }
        }
      ])
    const [, early] = await service[CDN_SYNC]({ domain, min: start })
    expect(early[4]).toBe(trigger)
    const [, due] = await service[CDN_SYNC]({ domain, min: trigger })
    expect(due[4]).toBeGreaterThan(trigger)
  }
})

test('the summary must not override the actual thirty-day leaf', async () => {
  const start = Date.UTC(2026, 0, 1),
    expires_on = new Date(start + 30 * 86400000).toISOString(),
    service = saas(() => [
      {
        ...row,
        ssl: {
          ...row.ssl,
          expires_on,
          certificates: [
            { issued_on: new Date(start).toISOString(), expires_on }
          ]
        }
      }
    ])
  const [, state] = await service[CDN_SYNC]({ domain, min: start / 60000 })
  expect(state[4]).toBe(start / 60000 + 27 * 1440)
})

describe('managed certificate database batches', () => {
  const [sql, q, sync] = setup(),
    zone = 'ff00112233445566778899aabbccddee',
    accounts = { zone: [zone, 'mail', 'private-secret'] },
    names = ['one.test', 'two.test', 'three.test'],
    saas_li = names.map((name) => [name, 'zone'])

  test('one binding/claim and one write handle mixed results without credentials', async () => {
    await sync(names)
    await q(
      'ALTER TABLE cert.cf_hostname ALTER COLUMN id RESTART WITH 9007199254740993'
    )
    const calls = [],
      trace = {
        unsafe: (text, args) => {
          calls.push([text, args])
          return sql.unsafe(text, args)
        }
      },
      read = (_, path) => {
        const hostname = path.split('=')[1]
        if (hostname === names[1])
          throw Object.assign(Error('private'), { apiCode: 1404 })
        return [{ ...row, hostname, id: zone }]
      }
    await expect(syncDue(trace, accounts, saas_li, 60, read)).rejects.toThrow(
      '1404'
    )
    expect(calls).toHaveLength(2)
    expect(JSON.stringify(calls)).not.toContain('private-secret')
    expect(await q('SELECT count(*)::integer FROM cert.cf_cert')).toEqual([[2]])
    expect(
      await q(`SELECT d.domain,r.err,r.attempt,h.next_ts FROM cert.cf_hostname h
      JOIN cert.domain d ON d.id=h.domain_id JOIN cert.task_retry r ON r.subject_id=h.id`)
    ).toEqual([[names[1], 1404, 1, 65]])
    await syncDue(trace, accounts, saas_li, 61, fail)
    expect(calls).toHaveLength(3)
  })

  test('a superseded claim cannot write a certificate or a challenge', async () => {
    await sync([domain])
    await syncDue(sql, accounts, [[domain, 'zone']], 60, async () => {
      await q('SELECT * FROM cert.cf_claim(65,70,4,NULL)')
      return [
        {
          ...row,
          id: zone,
          status: 'pending',
          ownership_verification: {
            name: '_cf-custom-hostname.' + domain,
            type: 'txt',
            value: 'stale'
          }
        }
      ]
    })
    expect(await q('SELECT check_ts,next_ts FROM cert.cf_hostname')).toEqual([
      [null, 70]
    ])
    expect(await q('SELECT 1 FROM cert.cf_cert')).toEqual([])
    expect(await q('SELECT 1 FROM cert.challenge_value')).toEqual([])
  })
})
