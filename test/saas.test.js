import { expect, test } from 'bun:test'
import api from '_/lib/api.js'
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

test('all certificate providers expose sync and clean', () => {
  for (const open of [cdn, esa, saas]) {
    const service = open('id', 'key')
    expect(service[CDN_SYNC]).toBeFunction()
    expect(service[CDN_CLEAN]).toBeFunction()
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
  expect(await service[CDN_CLEAN]()).toEqual([0, 0])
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
