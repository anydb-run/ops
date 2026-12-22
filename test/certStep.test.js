import bind from '../cf/ops/src/cert/cf/bind.js'
import {
  uuidBuf,
  uuidHex,
  uuidText,
  HOST,
  SSL,
  decode,
  encode
} from '../cf/ops/src/cert/cf/code.js'
import { expect, test } from 'bun:test'
import { derToPem } from 'lib/acme/b64.js'
import {
  derBitStr,
  derInt,
  derOid,
  derSeq,
  derTag,
  derUtf8
} from 'lib/acme/derEncode.js'
import { certCronTick } from '../cf/ops/src/cert/step.js'
import { workDue } from '../cf/ops/src/cert/cron.js'
import { domainSync } from '../cf/ops/src/cert/DOMAIN.js'
import { challengeTick, enqueue, ACME } from '../cf/ops/src/cert/challenge.js'
import { saasSync, syncDue } from '../cf/ops/src/cert/saas.js'
import { open } from 'lib/cloud/cloudflare/saas.js'
import setup from './certDb.js'

const [sql, q, sync] = setup(),
  certWorkDue = async (sql, min) => (await workDue(sql, min))[0],
  remote = 'ffeeddcc-bbaa-4977-a234-56789abcdef0',
  zone = 'ffffffffffffffff0000000000000001',
  bindOne = async (dom) =>
    (await bind(sql, [[dom[1], 'site']], { site: [zone, 'user', 'key'] })).get(
      dom[1]
    ),
  makeTestCertPem = (nb, na) => {
    const enc = new TextEncoder()
    return derToPem(
      derSeq([
        derSeq([
          derTag(0xa0, derInt(Uint8Array.of(2))),
          derInt(Uint8Array.of(1)),
          derSeq([derOid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02])]),
          derSeq([derUtf8('test')]),
          derSeq([derTag(0x17, enc.encode(nb)), derTag(0x17, enc.encode(na))])
        ]),
        derSeq([derOid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02])]),
        derBitStr(Uint8Array.of(1))
      ]),
      'CERTIFICATE'
    )
  },
  deps = (tokens = [], ready = () => true) => [
    ([name]) => [name, 'finalize', tokens],
    ready,
    () => {},
    () => ['ready'],
    () => ['pem', 'csr'],
    () => ['valid', 'url'],
    () => makeTestCertPem('261221000000Z', '270321000059Z')
  ],
  memory = (records) => () => async () => [
    [...records],
    async (add, drop) => {
      for (const v of add) records.add(v)
      for (const v of drop) records.delete(v)
    }
  ]

test('minute storage, bigint identity and constant live rows across renewals', async () => {
  const records = new Set(['"other"', '"shared"']),
    domains = await sync(undefined, memory(records))
  expect(BigInt(domains[0][0])).toBeGreaterThan(BigInt(Number.MAX_SAFE_INTEGER))
  expect(await q('SELECT pg_column_size(100::int)')).toEqual([[4]])
  expect(
    await q(
      "SELECT count(*)::int FROM information_schema.columns WHERE table_schema='cert' AND column_name='id' AND data_type='bigint' AND is_identity='YES'"
    )
  ).toEqual([[16]])
  for (let i = 0; i < 10; i++) {
    const min = 100 + i * 20,
      dep = deps([
        ['a', 'shared'],
        ['b', 'own' + i]
      ])
    await q('UPDATE cert.domain SET renew_ts=$1', [min])
    expect(await certWorkDue(sql, min)).toBe(true)
    await certCronTick(sql, domains, min, dep)
    expect(await q('SELECT state FROM cert.cert_job')).toEqual([[1]])
    await challengeTick(sql, domains, min)
    expect(records.size).toBe(3)
    await certCronTick(sql, domains, min + 1, dep)
    await certCronTick(sql, domains, min + 2, dep)
    await challengeTick(sql, domains, min + 3)
    expect(records).toEqual(new Set(['"other"', '"shared"']))
    expect(await certWorkDue(sql, min + 3)).toBe(false)
    expect(await q('SELECT expire_ts FROM cert.cert')).toEqual([
      [Date.UTC(2027, 2, 21) / 60000]
    ])
  }
  for (const table of [
    'cert_job',
    'acme_order',
    'acme_authorization',
    'challenge_value',
    'dns_job',
    'task_retry'
  ])
    expect(await q('SELECT 1 FROM cert.' + table)).toEqual([])
  for (const table of [
    'domain',
    'cert',
    'challenge_record_set',
    'cdn',
    'cdn_job'
  ])
    expect(await q('SELECT 1 FROM cert.' + table)).toEqual([[1]])
})

test('blocked DNS cleanup does not block publication or issuance elsewhere', async () => {
  const started = Promise.withResolvers(),
    done = Promise.withResolvers(),
    records = new Set(),
    domains = await sync(
      ['slow.test', 'fast.test'],
      () => async (name, rr, signal) => {
        if (name === 'fast.test') return memory(records)()()
        started.resolve()
        return new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(Error('timeout')))
          void (async () => {
            await done.promise
            reject(Error('timeout'))
          })()
        })
      }
    )
  await enqueue(sql, domains[0][0], ACME, 'old', 90, 99)
  await q('UPDATE cert.challenge_value SET owned=true')
  const dep = deps([['url', 'new']])
  await certCronTick(sql, domains, 100, dep)
  const running = challengeTick(sql, domains, 100, 3000)
  await started.promise
  for (let i = 0; i < 100 && !records.size; i++) await Bun.sleep(5)
  expect(records.has('"new"')).toBe(true)
  await certCronTick(sql, domains, 101, dep)
  await certCronTick(sql, domains, 102, dep)
  expect(
    await q(
      'SELECT domain FROM cert.cert JOIN cert.domain ON domain_id=domain.id'
    )
  ).toEqual([['fast.test']])
  done.resolve()
  await running
  expect(await q('SELECT attempt FROM cert.task_retry')).toEqual([[1]])
  expect(await q('SELECT next_ts FROM cert.dns_job')).toEqual([[105]])
  for (const min of [105, 115, 135, 175, 235])
    await challengeTick(sql, domains, min, 5)
  expect(await q('SELECT 1 FROM cert.dns_job')).toEqual([])
  expect(await q('SELECT 1 FROM cert.task_retry')).toEqual([])
  expect(await q('SELECT value FROM cert.challenge_value')).toEqual([['old']])
  await challengeTick(
    sql,
    await sync(['slow.test', 'fast.test'], memory(records)),
    235 + 1440
  )
  expect(await q('SELECT 1 FROM cert.challenge_value')).toEqual([])
})

test('failed orders discard payloads, then delete the job on the sixth timeout', async () => {
  const records = new Set(),
    domains = await sync(undefined, memory(records)),
    dep = deps([['url', 'v']], () => false)
  let min = 1
  for (const delay of [5, 10, 20, 40, 60, 1440]) {
    await certCronTick(sql, domains, min, dep)
    await challengeTick(sql, domains, min)
    expect(records.size).toBe(1)
    await certCronTick(sql, domains, min + 15, dep)
    await challengeTick(sql, domains, min + 15)
    expect(records.size).toBe(0)
    expect(await q('SELECT 1 FROM cert.acme_order')).toEqual([])
    min += 15 + delay
  }
  expect(await q('SELECT 1 FROM cert.cert_job')).toEqual([])
  expect(await certWorkDue(sql, min - 1)).toBe(false)
  expect(await certWorkDue(sql, min)).toBe(true)
})

test('SaaS ownership never writes ACME and is released on activation', async () => {
  const records = new Set(),
    domains = await sync(undefined, memory(records), undefined, []),
    row = {
      hostname: domains[0][1],
      id: remote,
      status: 'pending',
      ssl: { method: 'http', status: 'pending_issuance' },
      ownership_verification: {
        name: '_cf-custom-hostname.example.org',
        type: 'txt',
        value: 'proof'
      }
    },
    service = open(() => [row])
  expect(await certWorkDue(sql, 1)).toBe(false)
  const cf = await bindOne(domains[0])
  await saasSync(sql, service, domains[0], cf, 1)
  await challengeTick(sql, domains, 1)
  expect(records.size).toBe(1)
  expect(await q('SELECT kind FROM cert.challenge_record_set')).toEqual([[2]])
  row.status = 'active'
  await saasSync(sql, service, domains[0], cf, 6)
  await challengeTick(sql, domains, 6)
  expect(records.size).toBe(0)
})

test('an accepted deletion keeps ownership until a later read confirms absence', async () => {
  let visible = true,
    writes = 0
  const domains = await sync(undefined, () => async () => [
    visible ? ['"old"'] : [],
    async (_, drop) => {
      if (visible && drop.includes('"old"')) {
        ++writes
        return true
      }
    }
  ])
  await enqueue(sql, domains[0][0], ACME, 'old', 1, 2)
  await q('UPDATE cert.challenge_value SET owned=true')
  await challengeTick(sql, domains, 3)
  expect(await q('SELECT owned FROM cert.challenge_value')).toEqual([[true]])
  expect(await q('SELECT next_ts FROM cert.dns_job')).toEqual([[4]])
  visible = false
  await challengeTick(sql, domains, 4)
  expect(await q('SELECT 1 FROM cert.challenge_value')).toEqual([])
  expect(writes).toBe(1)
})

test('temporary SaaS proof can be reissued after expiry on the same hostname ID', async () => {
  const values = new Set(),
    domains = await sync(undefined, memory(values), undefined, []),
    host = domains[0],
    proof = {
      name: '_cf-custom-hostname.' + host[1],
      type: 'txt',
      value: 'first'
    },
    provider = open(() => [
      {
        id: remote,
        hostname: host[1],
        status: 'pending',
        ssl: { status: 'pending_validation' },
        ownership_verification: proof
      }
    ]),
    cf = await bindOne(host)
  await saasSync(sql, provider, host, cf, 1)
  await challengeTick(sql, domains, 1)
  await challengeTick(sql, domains, 61)
  expect(values.size).toBe(0)
  proof.value = 'second'
  await saasSync(sql, provider, host, cf, 66)
  await challengeTick(sql, domains, 66)
  expect(values).toEqual(new Set(['"second"']))
  expect(await q('SELECT 1 FROM cert.cf_cert')).toEqual([[1]])
  expect(await q('SELECT 1 FROM cert.challenge_value')).toEqual([[1]])
})

test('finalization response loss reuses the saved key without issuing a second request', async () => {
  const domains = await sync(),
    dep = deps()
  let attempts = 0
  dep[3] = () => (attempts ? ['valid', null, 'download'] : ['ready'])
  dep[5] = () => {
    ++attempts
    throw Error('network timeout')
  }
  for (const min of [1, 2, 3]) await certCronTick(sql, domains, min, dep)
  expect(attempts).toBe(1)
  expect(await q('SELECT 1 FROM cert.cert')).toEqual([[1]])
  expect(await q('SELECT 1 FROM cert.cert_job')).toEqual([])
  expect(await q('SELECT 1 FROM cert.acme_order')).toEqual([])
})

test('removing the last distribution binding retires its active order', async () => {
  const values = new Set(),
    dns = memory(values),
    domains = await sync(undefined, dns)
  await certCronTick(sql, domains, 1, deps([['u', 'v']]))
  await challengeTick(sql, domains, 1)
  const active = await sync(undefined, dns, undefined, [])
  expect(await q('SELECT 1 FROM cert.cert_job')).toEqual([])
  await challengeTick(sql, active, 2)
  expect(values.size).toBe(0)
  expect(await certWorkDue(sql, 3)).toBe(false)
})

test('uuid helpers round-trip bytes and keep provider status codes stable', () => {
  for (const raw of [
    zone,
    '00000000000000000000000000000000',
    '8000000000000000ffffffffffffffff'
  ])
    expect(uuidHex(uuidBuf(raw))).toBe(raw)
  expect(uuidText(uuidBuf(remote))).toBe(remote)
  for (const states of [HOST, SSL]) {
    for (const state of states)
      expect(decode(states, encode(states, state))).toBe(state)
    expect(encode(states, 'future_status')).toBe(0)
    expect(decode(states, 999)).toBe('unknown')
  }
})

test('zone IDs are shared and stable, failed checks retire without leaving children', async () => {
  const [first, second] = await sync(['one.test', 'two.test']),
    accounts = { site: [zone, 'mail', 'key'] },
    rows = [
      [first[1], 'site'],
      [second[1], 'site']
    ],
    ids = await bind(sql, rows, accounts),
    reversed = await bind(sql, rows.toReversed(), accounts)
  expect(ids.get(first[1])).toBe(reversed.get(first[1]))
  expect(await q('SELECT 1 FROM cert.cf_zone')).toEqual([[1]])
  let calls = 0
  const fail = open(() => {
      calls++
      throw Object.assign(Error('private'), { apiCode: 1404 })
    }),
    id = ids.get(first[1])
  for (const min of [1, 6, 16, 36, 76, 136]) {
    await expect(saasSync(sql, fail, first, id, min)).rejects.toThrow('1404')
    await saasSync(sql, fail, first, id, min)
  }
  expect(calls).toBe(6)
  expect(await q('SELECT 1 FROM cert.task_retry')).toEqual([])
  const ok = open(() => [
    {
      hostname: first[1],
      id: remote,
      status: 'active',
      ssl: { status: 'active', method: 'http' }
    }
  ])
  await saasSync(sql, ok, first, id, 136 + 1440)
  const [[uuid, h, s]] = await q(
    'SELECT uuid,f.status,s.status FROM cert.cf_hostname f JOIN cert.cf_cert s ON s.cf_hostname_id=f.id'
  )
  expect(uuidText(uuid)).toBe(remote)
  expect([h, s]).toEqual([2, 4])
  await bind(sql, [rows[1]], accounts)
  expect(await q('SELECT 1 FROM cert.cf_cert')).toEqual([])
  expect(await q('SELECT 1 FROM cert.cf_zone')).toEqual([[1]])
  await bind(sql, [], {})
  for (const table of ['cf_hostname', 'cf_zone', 'task_retry', 'cf_cert'])
    expect(await q('SELECT 1 FROM cert.' + table)).toEqual([])
})

test('DNS cleanup uses the same account after a domain is removed', async () => {
  const records = new Set(),
    dns = memory(records),
    domains = await sync(['old.test', 'kept.test'], dns)
  await enqueue(sql, domains[0][0], ACME, 'old', 1, 100)
  await challengeTick(sql, domains, 1)
  expect(records.size).toBe(1)
  const kept = await sync(['kept.test'], dns)
  await challengeTick(sql, kept, 2)
  expect(records.size).toBe(0)
  expect(await q('SELECT 1 FROM cert.challenge_value')).toEqual([])
})

test('a rotated ownership value waits for removal, then publishes on the next check', async () => {
  const records = new Set(),
    domains = await sync(undefined, memory(records), undefined, []),
    host = domains[0],
    cf = await bindOne(host),
    owner = {
      name: '_cf-custom-hostname.' + host[1],
      type: 'txt',
      value: 'first'
    },
    service = open(() => [
      {
        id: remote,
        hostname: host[1],
        status: 'pending',
        ssl: { status: 'pending_validation' },
        ownership_verification: owner
      }
    ])
  await saasSync(sql, service, host, cf, 1)
  await challengeTick(sql, domains, 1)
  owner.value = 'second'
  await saasSync(sql, service, host, cf, 6)
  await challengeTick(sql, domains, 6)
  await saasSync(sql, service, host, cf, 11)
  await challengeTick(sql, domains, 11)
  expect(records).toEqual(new Set(['"second"']))
})

test('concurrent shared-zone scans leave no orphaned bindings', async () => {
  const [a, b] = await sync(['one.test', 'two.test']),
    accounts = { site: [zone, 'user', 'key'] }
  await bind(sql, [[a[1], 'site']], accounts)
  await Promise.all([bind(sql, [], {}), bind(sql, [[b[1], 'site']], accounts)])
  expect(
    await q(
      'SELECT 1 FROM cert.cf_hostname f LEFT JOIN cert.cf_zone z ON f.zone_id=z.id WHERE z.id IS NULL'
    )
  ).toEqual([])
  expect(await q('SELECT 1 FROM cert.cf_hostname')).toEqual([[1]])
})

test('the database wakes each issuer only when its own validity window opens', async () => {
  const domains = await sync(),
    host = domains[0],
    cf = await bindOne(host),
    day = 1440,
    start = Date.UTC(2026, 11, 21) / 60000,
    end = Date.UTC(2027, 2, 21) / 60000,
    dep = deps(),
    issued = start + 14 * day
  await certCronTick(sql, domains, issued, dep)
  await certCronTick(sql, domains, issued + 1, dep)
  const check = (opened) =>
    open(() => [
      {
        id: remote,
        hostname: host[1],
        status: 'active',
        ssl: {
          status: 'active',
          method: 'http',
          certificates: [
            {
              not_before: new Date(opened * 60000).toISOString(),
              expires_on: new Date(end * 60000).toISOString()
            }
          ]
        }
      }
    ])
  await saasSync(sql, check(start), host, cf, issued)
  const due = end - 9 * day
  expect(await q('SELECT renew_ts FROM cert.domain')).toEqual([[due]])
  expect(await workDue(sql, due - 1)).toEqual([false, false])
  expect(await workDue(sql, due)).toEqual([true, true])
  await saasSync(sql, check(start), host, cf, due)
  expect(await workDue(sql, due)).toEqual([true, false])
  await certCronTick(sql, domains, due - 1, dep)
  expect(await q('SELECT 1 FROM cert.cert_job')).toEqual([])
  await certCronTick(sql, domains, due, dep)
  expect(await q('SELECT 1 FROM cert.cert_job')).toEqual([[1]])
})

test('stale zone credentials cannot starve later due hostnames', async () => {
  const names = ['a.test', 'b.test', 'c.test', 'd.test', 'e.test'],
    domains = new Map((await sync(names)).map((dom) => [dom[1], dom])),
    saas = names.map((name, i) => [name, i < 4 ? 'old' : 'ok']),
    accounts = {
      old: ['0123456789abcdef0123456789abcdef', 'email', 'value'],
      ok: [zone, 'email', 'value']
    }
  await bind(sql, saas, accounts)
  const service = () => [
    {
      id: remote,
      hostname: names[4],
      status: 'active',
      ssl: { status: 'active', method: 'http' }
    }
  ]
  await expect(
    syncDue(sql, { ok: accounts.ok }, saas, domains, 50, service)
  ).rejects.toThrow('Cloudflare')
  expect(await q('SELECT count(*)::int FROM cert.task_retry')).toEqual([[4]])
  await syncDue(sql, { ok: accounts.ok }, saas, domains, 51, service)
  expect(await q('SELECT status FROM cert.cf_cert')).toEqual([[4]])
})

test('enqueueing an existing value again adopts the new deadline', async () => {
  const [domain_id] = (await sync())[0]
  await enqueue(sql, domain_id, ACME, 'v', 10, 20)
  await enqueue(sql, domain_id, ACME, 'v', 30, 60)
  expect(await q('SELECT expire_ts FROM cert.challenge_value')).toEqual([[60]])
})

test('one owner can hold accounts in two services of the same cloud', async () => {
  await domainSync(sql, [
    [
      'example.org',
      ['aliyun', 'dns', 'same@test', ['ak', 'sk'], () => {}],
      [['aliyun', 'cdn', 'same@test', ['ak', 'sk'], () => {}]]
    ]
  ])
  expect(await q('SELECT count(*)::int FROM cert.cloud')).toEqual([[1]])
  expect(await q('SELECT count(*)::int FROM cert.service')).toEqual([[2]])
  expect(await q('SELECT count(*)::int FROM cert.user')).toEqual([[1]])
  expect(await q('SELECT count(*)::int FROM cert.account')).toEqual([[2]])
})

test('the failure stays recorded while a timed out order is retried', async () => {
  const records = new Set(),
    domains = await sync(undefined, memory(records)),
    dep = deps([['u', 'v']], () => false)
  await certCronTick(sql, domains, 1, dep)
  await certCronTick(sql, domains, 16, dep)
  expect(await q('SELECT state FROM cert.cert_job')).toEqual([[9]])
  expect(await q('SELECT attempt,err FROM cert.task_retry')).toEqual([[1, 1]])
  // The retry waits for the pending challenge, so the DNS queue must finish first.
  await challengeTick(sql, domains, 16)
  expect(await q('SELECT 1 FROM cert.challenge_value')).toEqual([])
  await certCronTick(sql, domains, 21, dep)
  expect(await q('SELECT attempt,err FROM cert.task_retry')).toEqual([[1, 1]])
})

test('a site added back after removal issues immediately', async () => {
  await sync()
  await q('UPDATE cert.domain SET renew_ts=5000')
  await sync([])
  expect(await q('SELECT 1 FROM cert.domain')).toEqual([])
  await sync()
  expect(await certWorkDue(sql, 1)).toBe(true)
})
