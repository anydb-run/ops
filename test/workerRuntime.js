import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import wrangler from '../cf/ops/wrangler.js'

// Run in a fresh process so mocked provider modules cannot affect other tests.
let started, pending

const zone = 'a'.repeat(32),
  hostname = 'example.test',
  outcomes = [],
  events = [],
  cleanup = [],
  rows = (text) => {
    events.push(text)
    if (text.includes('cert.tick(')) return [[[], [], [], true, []]]
    if (text.includes('cert.cf_claim('))
      return [[1, hostname, zone, null, null]]
    if (text.includes('cert.view_state('))
      return [[{ domain_li: [], saas: [] }]]
    if (text.includes('monitor.view_state(')) return [[{ ok: true }, []]]
    return []
  },
  db = {
    prepare: (text) => ({
      bind(...args) {
        if (text.includes('cert.cf_finish('))
          outcomes.push(JSON.parse(args[2])[0][1])
        return this
      },
      raw: async () => rows(text),
      all: async () => ({ results: rows(text) })
    }),
    end: async () => events.push('end')
  },
  env = {
    get [wrangler.hyperdrive.binding]() {
      events.push('open')
      return db
    },
    HYPERDRIVE: db
  }

mock.module('cloudflare:workers', () => ({
  env,
  waitUntil: (task) => cleanup.push(task)
}))
mock.module('cloudflare:sockets', () => ({
  connect: () => assert.fail('unexpected socket')
}))
mock.module('lib/cloud/cloudflare/api.js', () => ({
  default: async () => {
    started.resolve()
    return pending.promise
  }
}))

const { default: worker } = await import('../cf/ops/src/index.js'),
  { default: PG } = await import('_/db/pg/HYPERDRIVE.js'),
  get = (path) =>
    worker.fetch(new Request('https://example.test' + path), secret),
  secret = {
    OPS_CONFIG: JSON.stringify([[[], [], [[hostname, 'zone']]], [], []]),
    CF_SAAS: JSON.stringify({ zone: [zone, 'test', 'test'] })
  }
assert.equal((await get('/missing')).status, 404)
assert.deepEqual(events, [])
for (const status of [0, 503]) {
  events.length = 0
  started = Promise.withResolvers()
  pending = Promise.withResolvers()
  const tasks = []
  worker.scheduled({ scheduledTime: status ? 120000 : 60000 }, secret, {
    waitUntil: (task) => tasks.push(task)
  })
  await Promise.race([
    started.promise,
    Promise.all(tasks).then(() => assert.fail('missing certificate task'))
  ])
  await Bun.sleep(0)
  assert.equal(tasks.length, 1)
  assert.equal(cleanup.length, 0)
  if (status) pending.reject(Object.assign(Error('unavailable'), { status }))
  else
    pending.resolve([
      {
        hostname,
        id: 'b'.repeat(32),
        status: 'active',
        ssl: { method: 'http', status: 'active' }
      }
    ])
  await Promise.all(tasks)
  await Promise.all(cleanup.splice(0))
  assert.deepEqual(
    events.filter((e) => e === 'open' || e === 'end'),
    ['open', 'end']
  )
  for (const name of [
    'monitor.ping_save',
    'cert.tick',
    'cert.cf_claim',
    'cert.cf_finish'
  ])
    assert.equal(events.filter((e) => e.includes(name)).length, 1, name)
  assert.equal(events.at(-1), 'end')
}
assert.deepEqual(outcomes, [0, 503])
for (const path of ['/', '/monitor', '/cert']) {
  events.length = 0
  assert.equal((await (await get(path)).json()).ok, true)
  await Promise.all(cleanup.splice(0))
  assert.equal(events.length, 3)
  assert.equal(events[0], 'open')
  assert.equal(events[2], 'end')
}
events.length = 0
await PG((sql) => sql.unsafe('SELECT 1'))
await Promise.all(cleanup)
assert.deepEqual(events, ['SELECT 1', 'end'])

// Cleanup must keep its own work alive even after the DB branch has settled.
{
  const domain = 'cdn.example.test',
    id = 'old',
    tasks = [],
    now = Date.UTC(2027, 0, 1, 0, 17),
    submitted = Promise.withResolvers(),
    released = Promise.withResolvers()
  let settled = false
  mock.module('lib/cloud/tencent/api.js', () => ({
    default: () => ({
      DescribeCertificates: async () => ({
        TotalCount: 1,
        Certificates: [
          {
            Domain: domain,
            CertSANs: [domain],
            Alias: 'ops-' + domain,
            CertificateId: id,
            Status: 3,
            CertEndTime: '2026-01-01 00:00:00'
          }
        ]
      }),
      DescribeZones: async () => ({
        TotalCount: 1,
        Zones: [{ ZoneName: hostname, ZoneId: 'zone' }]
      }),
      DescribeAccelerationDomains: async () => ({
        TotalCount: 1,
        AccelerationDomains: [
          {
            DomainName: domain,
            DomainStatus: 'online',
            IdentificationStatus: 'finished',
            Certificate: {
              Mode: 'eofreecert_manual',
              List: [
                {
                  CertId: 'new',
                  Status: 'deployed',
                  ExpireTime: '2028-01-01T00:00:00Z'
                }
              ]
            }
          }
        ]
      }),
      DeleteCertificate: async (params) => {
        submitted.resolve(params)
        return released.promise
      }
    })
  }))
  events.length = 0
  worker.scheduled(
    { scheduledTime: now },
    {
      OPS_CONFIG: secret.OPS_CONFIG,
      CERT_CLEAN: JSON.stringify([[['test', 'test']], [[0, hostname, domain]]])
    },
    { waitUntil: (task) => tasks.push(task) }
  )
  assert.equal(tasks.length, 1)
  const finished = Promise.all(tasks).then(() => {
    settled = true
  })
  assert.deepEqual(await Promise.race([submitted.promise, finished]), {
    CertificateId: id,
    IsCheckResource: true
  })
  await Bun.sleep(1)
  assert.equal(settled, false)
  assert.equal(events.at(-1), 'end')
  released.resolve({ TaskId: 'unused' })
  await finished
}
