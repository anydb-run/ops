import { expect, test } from 'bun:test'
import check, { pgOpen } from './anydbIsolation.js'

const read = (name) =>
    new Map([
      ['PG_HOST', 'pg.fixture.test'],
      ['PG_PORT', '5432'],
      ['S3_HOST', 's3.fixture.test'],
      ['S3_PORT', '443'],
      ['APPROVE', 'pg.fixture.test:5432|s3.fixture.test:443'],
      ['REGION', 'us-east-1'],
      ...['A', 'B'].flatMap((prefix) => [
        [prefix + '_ORG', 'lab-' + prefix.toLowerCase()],
        [prefix + '_PG_PASSWORD', 'fake-pg-' + prefix],
        [prefix + '_ACCESS_KEY', 'fake-key-' + prefix],
        [prefix + '_SECRET_KEY', 'fake-sign-' + prefix]
      ])
    ]).get(name.replace(/^ANYDB_PROBE_/, '')),
  mock = async (fault = '') => {
    const table = new Map(),
      object = new Map(),
      report = [],
      call = [],
      open_li = [],
      open = (host, port, tenant) => {
        const [org] = tenant
        open_li.push([host, port, tenant])
        if (fault === 'openFailB' && org === 'lab-b')
          throw Error('fake-secret open failed')
        return {
          unsafe: (sql, param_li) => {
            const name = sql.match(
                /public\.anydb_probe_[0-9a-f]{32}_[01]/
              )?.[0],
              op = sql.split(' ')[0],
              current = table.get(name)
            call.push(op)
            if (!name) throw Error('missing random table')
            if (op === 'CREATE') {
              if (fault === 'create') throw Error('fake-pg-A pg.fixture.test')
              table.set(name, [org])
              return
            }
            if (!current) {
              if (fault === 'pgStillExists')
                return { values: () => [['stale']] }
              throw Object.assign(Error('missing'), {
                errno: fault === 'pgCleanupDenied' ? '42501' : '42P01'
              })
            }
            if (current[0] !== org && fault !== 'pgLeak') {
              if (fault === 'pgTableInvisible')
                throw Object.assign(Error('hidden'), { sqlState: '42P01' })
              if (fault === 'pgAuthErr')
                throw Object.assign(Error('fake-pg-B'), { errno: '28P01' })
              if (fault === 'pgDenyMutate' && op === 'INSERT')
                current.push(param_li[0])
              throw Object.assign(Error('fake-pg-B pg.fixture.test'), {
                errno: fault === 'timeout' ? '08006' : '42501'
              })
            }
            if (op === 'INSERT') {
              if (fault === 'writeB' && org === 'lab-b' && current.length === 1)
                throw Object.assign(Error('write failed'), { errno: '42501' })
              if (current.includes(param_li[0])) {
                if (fault === 'pgDupBypass') {
                  current.push(param_li[0])
                  return
                }
                if (fault === 'pgDupMutate') current[1] = 'tampered'
                throw Object.assign(Error('duplicate'), { errno: '23505' })
              }
              current.push(param_li[0])
              return
            }
            if (op === 'SELECT') {
              if (
                fault === 'pgMismatch' &&
                call.filter((item) => item === 'SELECT').length > 2
              )
                return { values: () => [['tampered']] }
              return {
                values: () => current.slice(1).map((marker) => [marker])
              }
            }
            if (op !== 'DROP' || current[0] !== org)
              throw Error('unexpected SQL')
            if (fault === 'pgCleanup') throw Error('drop failed fake-pg-A')
            table.delete(name)
          },
          close: () => {
            call.push('close')
            if (fault === 'closeFail') throw Error('close failed fake-pg-A')
          }
        }
      },
      send = async (request, options) => {
        const { headers, method, url } = request,
          path = new URL(url).pathname,
          owner = path.match(
            /^\/anydb-probe-lab-([ab])\/probe\/[0-9a-f]{32}$/
          )?.[1],
          actor = headers
            .get('authorization')
            ?.match(/Credential=fake-key-([AB])\//)?.[1]
            .toLowerCase(),
          error = (status, code) =>
            new Response(
              '<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>' +
                code +
                '</Code><Message>s3.fixture.test lab-' +
                owner +
                ' fake-key-A</Message><Resource>' +
                path +
                '</Resource><RequestId>req-1</RequestId></Error>',
              { status }
            )
        call.push(method)
        if (
          !owner ||
          !actor ||
          new URL(url).protocol !== 'https:' ||
          options.redirect !== 'error' ||
          !options.signal
        )
          throw Error('invalid signed request')
        if (actor !== owner) {
          expect(headers.has('if-none-match')).toBe(false)
          if (fault !== 's3Leak') {
            if (fault === 's3DenyMutate' && method === 'PUT')
              object.set(path, await request.text())
            if (fault === 'nested')
              return new Response(
                '<Error><Code>SignatureDoesNotMatch</Code><Code>AccessDenied</Code></Error>',
                { status: 403 }
              )
            if (fault === 'oversize')
              return new Response(
                '<Error><Code>AccessDenied</Code>' +
                  'x'.repeat(4096) +
                  '</Error>',
                { status: 403 }
              )
            if (fault === 'redirect') return new Response(null, { status: 307 })
            if (fault === 'transport')
              throw Error('fake-sign-B s3.fixture.test')
            if (fault === 's3Status404') return error(404, 'AccessDenied')
            if (fault === 's3CodeNoSuchKey') return error(403, 'NoSuchKey')
            return error(
              403,
              fault === 'signature' ? 'SignatureDoesNotMatch' : 'AccessDenied'
            )
          }
        }
        if (method === 'GET') {
          if (!object.has(path))
            return error(
              404,
              fault === 's3NoSuchBucket' ? 'NoSuchBucket' : 'NoSuchKey'
            )
          if (
            fault === 's3Mismatch' &&
            call.filter((item) => item === 'GET').length > 2
          )
            return new Response('tampered')
          return new Response(object.get(path))
        }
        if (method === 'PUT') {
          if (headers.get('if-none-match') === '*' && object.has(path)) {
            if (fault === 's3DupBypass') {
              object.set(path, await request.text())
              return new Response(null, { status: 200 })
            }
            if (fault === 's3DupMutate') object.set(path, 'tampered')
            return error(412, 'PreconditionFailed')
          }
          object.set(path, await request.text())
          return new Response(null, { status: 200 })
        }
        if (method !== 'DELETE' || !object.has(path) || owner !== actor)
          throw Error('unsafe cleanup')
        if (fault === 'cleanup') return error(403, 'AccessDenied')
        object.delete(path)
        if (fault === 's3StillExists') object.set(path, 'lingering')
        return new Response(null, { status: 204 })
      },
      emit_fail = fault === 'emitFail',
      status = await check(
        ['--live'],
        read,
        (row) => {
          report.push(row)
          if (emit_fail && report.length === 3) throw Error('sink error')
        },
        open,
        send
      )
    expect(open_li).toEqual([
      [
        'pg.fixture.test',
        5432,
        ['lab-a', 'fake-pg-A', 'fake-key-A', 'fake-sign-A']
      ],
      [
        'pg.fixture.test',
        5432,
        ['lab-b', 'fake-pg-B', 'fake-key-B', 'fake-sign-B']
      ]
    ])
    expect(JSON.stringify(report)).not.toMatch(
      /fake-|fixture\.test|lab-[ab]|us-east-1|anydb_probe|probe@|anydb-probe-/
    )
    expect(call.filter((op) => op === 'close')).toHaveLength(
      fault === 'openFailB' ? 1 : 2
    )
    expect(table.size).toBe(fault === 'pgCleanup' ? 2 : 0)
    expect(object.size).toBe(
      fault === 'cleanup' || fault === 's3StillExists' ? 2 : 0
    )
    if (fault === 'create') expect(call).not.toContain('DROP')
    if (fault === 'writeB')
      expect(call.filter((op) => op === 'DROP')).toHaveLength(2)
    return [status, report]
  }

test('no networking without explicit approval, two isolated tenants and TLS', async () => {
  let calls = 0
  const unexpected = () => {
    ++calls
  }
  for (const arg_li of [null, undefined, [], ['--live', 'extra'], ['--wrong']])
    expect(await check(arg_li, read, unexpected, unexpected, unexpected)).toBe(
      2
    )
  for (const [field, value] of [
    ['ANYDB_PROBE_PG_PORT', '0'],
    ['ANYDB_PROBE_PG_PORT', '05432'],
    ['ANYDB_PROBE_S3_PORT', '65536'],
    ['ANYDB_PROBE_S3_PORT', 'https'],
    ['ANYDB_PROBE_APPROVE', 'wrong'],
    ['ANYDB_PROBE_APPROVE', 'pg.fixture.test:5432|s3.fixture.test:444'],
    ['ANYDB_PROBE_APPROVE', undefined],
    ['ANYDB_PROBE_PG_HOST', 'user:pass@host'],
    ['ANYDB_PROBE_PG_HOST', 'localhost'],
    ['ANYDB_PROBE_S3_HOST', '127.0.0.1'],
    ['ANYDB_PROBE_REGION', ''],
    ['ANYDB_PROBE_REGION', 'us_east_1'],
    ['ANYDB_PROBE_A_ORG', 'Lab_A'],
    ['ANYDB_PROBE_A_ORG', '-lab'],
    ['ANYDB_PROBE_B_ORG', 'lab-a'],
    ['ANYDB_PROBE_B_PG_PASSWORD', 'fake-pg-A'],
    ['ANYDB_PROBE_B_ACCESS_KEY', 'fake-key-A'],
    ['ANYDB_PROBE_B_SECRET_KEY', 'fake-sign-A'],
    ['ANYDB_PROBE_A_PG_PASSWORD', ''],
    ['ANYDB_PROBE_A_PG_PASSWORD', '   '],
    ['NODE_TLS_REJECT_UNAUTHORIZED', '0']
  ]) {
    const invalid = (name) => (name === field ? value : read(name))
    expect(
      await check(['--live'], invalid, unexpected, unexpected, unexpected)
    ).toBe(2)
  }
  expect(
    await check(
      ['--live'],
      () => {
        throw Error('fake-secret read failed')
      },
      unexpected,
      unexpected,
      unexpected
    )
  ).toBe(2)
  expect(calls).toBe(0)
})

test('pgOpen routes via user@org against anydb_probe with strict TLS SNI', async () => {
  const sql = pgOpen('pg.fixture.test', 5432, ['lab-a', 'fake-pg-A'])
  try {
    expect(sql.options.adapter).toBe('postgres')
    expect(sql.options.hostname).toBe('pg.fixture.test')
    expect(sql.options.port).toBe(5432)
    expect(sql.options.username).toBe('probe@lab-a')
    expect(sql.options.database).toBe('anydb_probe')
    expect(sql.options.sslMode).toBe(4)
    expect(sql.options.tls.rejectUnauthorized).toBe(true)
    expect(sql.options.tls.servername).toBe('pg.fixture.test')
  } finally {
    await sql.close({ timeout: 0 })
  }
})

test('both identities read back unique values and are denied in both directions', async () => {
  const [status, report] = await mock(),
    [second, repeat] = await mock(),
    [invisible_status, invisible_report] = await mock('pgTableInvisible')
  expect([status, second, invisible_status]).toEqual([0, 0, 0])
  expect(report[0][0]).not.toEqual(repeat[0][0])
  expect(report).toHaveLength(34)
  expect(report.filter(([, , , actor, owner]) => actor !== owner)).toHaveLength(
    8
  )
  expect(
    report.every(
      (row) =>
        row.length === 9 &&
        row[0] === report[0][0] &&
        /^[0-9a-f]{32}$/.test(row[0]) &&
        Number.isInteger(row[1]) &&
        ['PG', 'S3'].includes(row[2]) &&
        [0, 1].includes(row[3]) &&
        [0, 1].includes(row[4]) &&
        typeof row[5] === 'string' &&
        Array.isArray(row[6]) &&
        typeof row[7] === 'string' &&
        typeof row[8] === 'boolean'
    )
  ).toBe(true)
  for (const protocol of ['PG', 'S3']) {
    const step_li = report
      .filter((row) => row[2] === protocol)
      .map((row) => row[1])
    expect(step_li).toEqual(step_li.map((_, idx) => idx + 1))
  }
  expect(report.every((row) => row.at(-1))).toBe(true)
  expect(invisible_report.every((row) => row.at(-1))).toBe(true)
})

test('leaks, transport faults, signature errors and cleanup failures never pass', async () => {
  for (const fault of [
    'pgLeak',
    'pgAuthErr',
    'pgDenyMutate',
    'pgDupBypass',
    'pgDupMutate',
    'pgMismatch',
    'pgCleanup',
    'pgCleanupDenied',
    'pgStillExists',
    'writeB',
    's3Leak',
    's3DenyMutate',
    's3Status404',
    's3CodeNoSuchKey',
    's3NoSuchBucket',
    's3DupBypass',
    's3DupMutate',
    's3Mismatch',
    's3StillExists',
    'timeout',
    'signature',
    'nested',
    'oversize',
    'transport',
    'redirect',
    'create',
    'cleanup',
    'emitFail',
    'openFailB',
    'closeFail'
  ]) {
    const [status, report] = await mock(fault)
    expect(status).toBe(1)
    if (!['emitFail', 'openFailB', 'closeFail'].includes(fault))
      expect(report.some((row) => !row.at(-1))).toBe(true)
  }
})

test('CLI stays offline by default and refuses live mode without prerequisites', () => {
  const entry = decodeURIComponent(
    new URL(import.meta.resolve('./anydbIsolationCheck.js')).pathname
  )
  for (const arg_li of [[], ['--live']]) {
    const { exitCode, stdout, stderr } = Bun.spawnSync({
      cmd: [process.execPath, '--no-env-file', entry, ...arg_li],
      env: {}
    })
    expect(exitCode).toBe(2)
    expect(stdout.toString()).toContain('未验收')
    expect(stdout.toString()).toContain('ANYDB_PROBE_')
    expect(stderr.length).toBe(0)
  }
})
