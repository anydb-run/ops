import { SQL } from 'bun'
import { AwsClient } from 'aws4fetch'
import { pgE, pgQ } from '../lib/db/pg.js'

const PREFIX = 'ANYDB_PROBE_',
  TIMEOUT_MS = 10000,
  CREATE = 0,
  WRITE = 1,
  READ = 2,
  REMOVE = 3,
  ACTION = ['create', 'write', 'read', 'remove'],
  HOST =
    /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
  isStr = (value) => typeof value === 'string',
  portOk = (port) =>
    isStr(port) && /^[1-9]\d{0,4}$/.test(port) && +port <= 65535,
  config = (read) => {
    const get = (name) => read(PREFIX + name),
      pg_host = get('PG_HOST'),
      pg_port = get('PG_PORT'),
      s3_host = get('S3_HOST'),
      s3_port = get('S3_PORT'),
      region = get('REGION'),
      approve = get('APPROVE'),
      pair = ['A_', 'B_'].map((prefix) =>
        ['ORG', 'PG_PASSWORD', 'ACCESS_KEY', 'SECRET_KEY'].map((name) =>
          get(prefix + name)
        )
      )
    if (
      !isStr(pg_host) ||
      !isStr(s3_host) ||
      !HOST.test(pg_host) ||
      !HOST.test(s3_host) ||
      !portOk(pg_port) ||
      !portOk(s3_port) ||
      !isStr(region) ||
      !/^[a-z0-9-]{1,40}$/.test(region) ||
      !isStr(approve) ||
      approve !== pg_host + ':' + pg_port + '|' + s3_host + ':' + s3_port ||
      pair.some(
        ([org, password, key, secret]) =>
          !isStr(org) ||
          !/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/.test(org) ||
          !isStr(password) ||
          !password.trim() ||
          !isStr(key) ||
          !key ||
          !isStr(secret) ||
          !secret ||
          /\s/.test(key + secret)
      ) ||
      pair[0].some((value, idx) => value === pair[1][idx])
    )
      return
    return [
      pg_host,
      +pg_port,
      'https://' + s3_host + ':' + s3_port,
      region,
      pair
    ]
  },
  pgQuery = async (sql, table, op, marker) => {
    if (op === READ) {
      const row_li = await pgQ(sql, 'SELECT marker FROM ' + table + ' LIMIT 2')
      return row_li.length === 1 && row_li[0][0] === marker ? 'OK' : 'MISMATCH'
    }
    if (op === CREATE)
      await pgE(
        sql,
        'CREATE TABLE ' +
          table +
          ' (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, marker TEXT NOT NULL UNIQUE)'
      )
    if (op === WRITE)
      await pgE(sql, 'INSERT INTO ' + table + ' (marker) VALUES ($1)', [marker])
    if (op === REMOVE) await pgE(sql, 'DROP TABLE ' + table)
    return 'OK'
  },
  pgRun = async (sql, table, op, marker) => {
    let timer
    const query = pgQuery(sql, table, op, marker)
    query.catch(() => {})
    try {
      return await Promise.race([
        query,
        new Promise((_, reject) => {
          timer = setTimeout(reject, TIMEOUT_MS)
        })
      ])
    } catch (error) {
      // Bun reports the server SQLSTATE separately from its own client error code.
      return (
        [error?.errno, error?.sqlState, error?.sqlstate, error?.code].find(
          (code) => ['42501', '42P01', '23505'].includes(code)
        ) ?? 'PG_ERROR'
      )
    } finally {
      clearTimeout(timer)
    }
  },
  textLimited = async (response) => {
    const reader = response.body?.getReader(),
      decoder = new TextDecoder()
    if (!reader) return ''
    let size = 0,
      text = ''
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) return text + decoder.decode()
        size += value.byteLength
        if (size > 4096) return ''
        text += decoder.decode(value, { stream: true })
      }
    } finally {
      await reader.cancel()
    }
  },
  s3Run = async (send, client, path, op, marker, conditional) => {
    const method = op === READ ? 'GET' : op === WRITE ? 'PUT' : 'DELETE',
      request = await client.sign(path, {
        method,
        body: op === WRITE ? marker : undefined,
        headers: conditional ? { 'If-None-Match': '*' } : undefined
      }),
      res = await send(request, {
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS)
      }),
      { status } = res
    if (status === 200 && op === READ)
      return (await textLimited(res)) === marker ? 'OK' : 'MISMATCH'
    if ((status === 200 && op === WRITE) || (status === 204 && op === REMOVE)) {
      await res.body?.cancel()
      return 'OK'
    }
    const code = (await textLimited(res)).match(
      /^\s*(?:<\?xml [^>]*\?>\s*)?<Error>\s*<Code>(AccessDenied|PreconditionFailed|NoSuchKey)<\/Code>[\s\S]*<\/Error>\s*$/
    )?.[1]
    return status + '/' + (code ?? 'OTHER')
  },
  verify = async (id, protocol, request, emit) => {
    const pg = protocol === 'PG',
      denied = pg ? ['42501', '42P01'] : ['403/AccessDenied'],
      duplicate = pg ? ['23505'] : ['412/PreconditionFailed'],
      missing = pg ? ['42P01'] : ['404/NoSuchKey'],
      created = [],
      check = async (actor, owner, op, expected = ['OK']) => {
        let actual = 'REQUEST_ERROR'
        try {
          actual = await request(actor, owner, op)
        } catch {
          // Transport failures never count as authorization decisions.
        }
        const ok = expected.includes(actual)
        try {
          emit([
            id,
            ++step,
            protocol,
            actor,
            owner,
            ACTION[op],
            expected,
            actual,
            ok
          ])
        } catch {
          // Keep tracking successful creates even if the report sink fails.
          passed = false
        }
        return ok
      }
    let step = 0,
      passed = true
    try {
      for (const owner of [0, 1]) {
        if (!(await check(owner, owner, pg ? CREATE : WRITE))) {
          passed = false
          break
        }
        created.push(owner)
        if (
          (pg && !(await check(owner, owner, WRITE))) ||
          !(await check(owner, owner, WRITE, duplicate)) ||
          !(await check(owner, owner, READ))
        ) {
          passed = false
          break
        }
      }
      if (passed) {
        for (const owner of created) {
          const peer = 1 - owner
          for (const op of [READ, WRITE])
            if (!(await check(peer, owner, op, denied))) passed = false
          if (!(await check(owner, owner, READ))) passed = false
        }
      }
    } finally {
      for (const owner of created)
        if (
          !(await check(owner, owner, REMOVE)) ||
          !(await check(owner, owner, READ, missing))
        )
          passed = false
    }
    return passed
  }

export const pgOpen = (hostname, port, [org, password]) =>
  new SQL({
    adapter: 'postgres',
    hostname,
    port,
    username: 'probe@' + org,
    password,
    database: 'anydb_probe',
    max: 1,
    connectionTimeout: 8,
    tls: { rejectUnauthorized: true, servername: hostname }
  })

export default async (arg_li, read, emit, open = pgOpen, send = fetch) => {
  if (!Array.isArray(arg_li) || arg_li.length !== 1 || arg_li[0] !== '--live')
    return 2
  let cfg, tls_reject
  try {
    cfg = config(read)
    tls_reject = read('NODE_TLS_REJECT_UNAUTHORIZED')
  } catch {
    return 2
  }
  if (!cfg || tls_reject === '0') return 2
  const [host, port, endpoint, region, pair] = cfg,
    id = crypto.randomUUID().replaceAll('-', ''),
    db = []
  let passed = false
  try {
    for (const tenant of pair) db.push(open(host, port, tenant))
    const client = pair.map(
        ([, , accessKeyId, secretAccessKey]) =>
          new AwsClient({
            accessKeyId,
            secretAccessKey,
            region,
            service: 's3',
            retries: 0
          })
      ),
      pg = await verify(
        id,
        'PG',
        (actor, owner, op) =>
          pgRun(
            db[actor],
            'public.anydb_probe_' + id + '_' + owner,
            op,
            id + actor
          ),
        emit
      ),
      s3 = await verify(
        id,
        'S3',
        (actor, owner, op) =>
          s3Run(
            send,
            client[actor],
            endpoint + '/anydb-probe-' + pair[owner][0] + '/probe/' + id,
            op,
            id + actor,
            actor === owner && op === WRITE
          ),
        emit
      )
    passed = pg && s3
  } catch {
    passed = false
  } finally {
    for (const sql of db) {
      try {
        await sql.close({ timeout: 1 })
      } catch {
        passed = false
      }
    }
  }
  return passed ? 0 : 1
}
