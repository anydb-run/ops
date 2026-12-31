#!/usr/bin/env bun
import { isIPv4, isIPv6 } from 'node:net'
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import { domainClean } from 'lib/dns/record.js'
import { HOST_IPV4, HOST_IPV6, HOST_NAME } from 'lib/host/flat.js'

const AUTH_URL =
    'https://auth.contabo.com/auth/realms/contabo/protocol/openid-connect/token',
  API_BASE = 'https://api.contabo.com/v1',
  LABEL_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/,
  CONF_REL_RE = /^[A-Za-z0-9._/-]+$/,
  PTR_PAGE_SIZE = 100,
  RETRY_MAX = 2,
  RETRY_BASE_MS = 200,
  RETRY_MAX_MS = 5000,
  IDEMPOTENT_METHOD_SET = new Set(['GET', 'PUT']),
  defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  isRetryStatus = (status) => status === 429 || (status >= 500 && status < 600),
  retryAfterMs = (res, max_ms = RETRY_MAX_MS) => {
    const raw = String(res?.headers?.get?.('retry-after') ?? '').trim()
    if (!raw) return 0
    if (/^\d+(?:\.\d+)?$/.test(raw)) {
      const sec = Number(raw)
      return Number.isFinite(sec) && sec > 0
        ? Math.min(max_ms, Math.round(sec * 1000))
        : 0
    }
    const at = Date.parse(raw)
    if (!Number.isFinite(at)) return 0
    const delta = at - Date.now()
    return delta > 0 ? Math.min(max_ms, Math.round(delta)) : 0
  },
  ptrRetryFetch = async (
    url,
    method,
    buildInit,
    fetch_impl = fetch,
    wait_fn = defaultSleep
  ) => {
    const upper = String(method || 'GET').toUpperCase(),
      max_retry = IDEMPOTENT_METHOD_SET.has(upper) ? RETRY_MAX : 0
    for (let attempt = 0; attempt <= max_retry; ++attempt) {
      let res
      try {
        res = await fetch_impl(url, buildInit())
      } catch (err) {
        if (attempt === max_retry) throw err
        await wait_fn(Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** attempt))
        continue
      }
      if (attempt < max_retry && isRetryStatus(res.status)) {
        const delay_ms = Math.min(
          RETRY_MAX_MS,
          Math.max(
            RETRY_BASE_MS * 2 ** attempt,
            retryAfterMs(res, RETRY_MAX_MS)
          )
        )
        await Promise.resolve(res.body?.cancel?.()).catch(() => {})
        await wait_fn(delay_ms)
        continue
      }
      return res
    }
  },
  expandIpv6 = (raw) => {
    let clean = String(raw).trim().toLowerCase()
    if (!isIPv6(clean)) throw new Error('Invalid IPv6 address: ' + raw)
    const last_colon = clean.lastIndexOf(':'),
      tail_part = last_colon >= 0 ? clean.slice(last_colon + 1) : ''
    if (tail_part && isIPv4(tail_part)) {
      const octets = tail_part.split('.').map(Number),
        hi = (((octets[0] << 8) | octets[1]) >>> 0).toString(16),
        lo = (((octets[2] << 8) | octets[3]) >>> 0).toString(16)
      clean = clean.slice(0, last_colon + 1) + hi + ':' + lo
    }
    const [head, tail] = clean.split('::'),
      left = head ? head.split(':') : [],
      right = tail !== undefined && tail ? tail.split(':') : [],
      fill = tail !== undefined ? 8 - left.length - right.length : 0
    if (fill < 0 || (tail === undefined && left.length !== 8)) {
      throw new Error('Malformed IPv6 address: ' + raw)
    }
    const groups = [...left, ...Array(fill).fill('0'), ...right]
    return groups.map((g) => g.replace(/^0+/, '') || '0').join(':')
  }

export const ipCanonical = (raw) => {
    const val = String(raw ?? '').trim()
    if (isIPv4(val)) return val
    if (isIPv6(val)) return expandIpv6(val)
    throw new Error('Invalid IP address: ' + raw)
  },
  ptrPlanBuild = (current_li, target_li, ttl = 3600) => {
    if (!Number.isInteger(ttl) || ttl < 1) {
      throw new Error('Invalid DNS TTL: expected positive integer')
    }
    const cur_map = new Map()
    for (const row of current_li ?? []) {
      if (!row?.ip) continue
      cur_map.set(ipCanonical(row.ip), {
        apiIp: String(row.ip).trim(),
        ptr: domainClean(row.ptr || ''),
        ttl: Number(row.ttl || 0)
      })
    }
    const plan_li = []
    for (const [raw_ip, raw_ptr] of target_li) {
      const canon = ipCanonical(raw_ip),
        ptr = domainClean(raw_ptr)
      if (!ptr || !ptr.includes('.')) {
        throw new Error('Invalid PTR hostname: ' + raw_ptr)
      }
      const cur = cur_map.get(canon)
      if (!cur) {
        plan_li.push({
          action: 'create',
          ip: raw_ip,
          apiIp: raw_ip,
          ptr,
          ttl,
          prev: ''
        })
      } else if (cur.ptr !== ptr) {
        plan_li.push({
          action: 'update',
          ip: raw_ip,
          apiIp: cur.apiIp,
          ptr,
          ttl,
          prev: cur.ptr
        })
      } else {
        plan_li.push({
          action: 'noop',
          ip: raw_ip,
          apiIp: cur.apiIp,
          ptr,
          ttl: cur.ttl || ttl,
          prev: cur.ptr
        })
      }
    }
    return plan_li
  }

export const contaboConfPath = (raw_conf) => {
  const rel = String(raw_conf ?? '').trim()
  if (
    !rel ||
    rel.startsWith('/') ||
    rel.includes('\\') ||
    /[\r\n\0]/.test(rel) ||
    !CONF_REL_RE.test(rel) ||
    rel.split('/').includes('..')
  ) {
    throw new Error('Invalid --contabo-conf path: ' + raw_conf)
  }
  return rel
}

const contaboTokenGet = async (auth, fetch_impl = fetch) => {
  const [client_id, client_secret, username, password] = auth,
    res = await fetch_impl(AUTH_URL, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id,
        client_secret,
        username,
        password,
        grant_type: 'password'
      })
    })
  if (!res.ok) {
    await Promise.resolve(res.body?.cancel?.()).catch(() => {})
    throw new Error('Contabo auth failed: HTTP ' + res.status)
  }
  const data = await res.json()
  if (!data?.access_token) {
    throw new Error('Contabo auth failed: missing access token')
  }
  return data.access_token
}

export const contaboPtrList = async (
    token,
    fetch_impl = fetch,
    wait_fn = defaultSleep
  ) => {
    const out = []
    for (let page = 1; ; ++page) {
      const res = await ptrRetryFetch(
        API_BASE + '/dns/ptrs?size=' + PTR_PAGE_SIZE + '&page=' + page,
        'GET',
        () => ({
          method: 'GET',
          redirect: 'error',
          signal: AbortSignal.timeout(30000),
          headers: {
            authorization: 'Bearer ' + token,
            'x-request-id': crypto.randomUUID()
          }
        }),
        fetch_impl,
        wait_fn
      )
      if (!res.ok) {
        await Promise.resolve(res.body?.cancel?.()).catch(() => {})
        throw new Error('Contabo PTR list failed: HTTP ' + res.status)
      }
      const data = await res.json(),
        rows = data?.data
      if (!Array.isArray(rows)) {
        throw new Error('Invalid Contabo PTR list payload')
      }
      out.push(...rows)
      const total_pages = data?._pagination?.totalPages,
        total_elements = data?._pagination?.totalElements
      if (Number.isSafeInteger(total_pages)) {
        if (page >= total_pages) break
        if (!rows.length) {
          throw new Error('Incomplete Contabo PTR pagination response')
        }
      } else if (Number.isSafeInteger(total_elements)) {
        if (out.length >= total_elements) break
        if (!rows.length) {
          throw new Error('Incomplete Contabo PTR pagination response')
        }
      } else if (rows.length < PTR_PAGE_SIZE) {
        break
      }
    }
    return out
  },
  contaboPtrApply = async (
    token,
    plan_li,
    fetch_impl = fetch,
    wait_fn = defaultSleep
  ) => {
    const done_li = []
    for (const item of plan_li) {
      if (item.action === 'noop') continue
      const is_create = item.action === 'create',
        method = is_create ? 'POST' : 'PUT',
        url = is_create
          ? API_BASE + '/dns/ptrs'
          : API_BASE + '/dns/ptrs/' + encodeURIComponent(item.apiIp),
        body = JSON.stringify(
          is_create
            ? { ip: item.ip, ptr: item.ptr, ttl: item.ttl }
            : { ptr: item.ptr, ttl: item.ttl }
        ),
        res = await ptrRetryFetch(
          url,
          method,
          () => ({
            method,
            redirect: 'error',
            signal: AbortSignal.timeout(30000),
            headers: {
              authorization: 'Bearer ' + token,
              'content-type': 'application/json',
              'x-request-id': crypto.randomUUID()
            },
            body
          }),
          fetch_impl,
          wait_fn
        )
      if (!res.ok) {
        await Promise.resolve(res.body?.cancel?.()).catch(() => {})
        throw new Error(
          'Contabo PTR ' +
            item.action +
            ' ' +
            item.apiIp +
            ' failed: HTTP ' +
            res.status
        )
      }
      done_li.push(item)
    }
    return done_li
  }

const targetLiFromHosts = (host_rows, domain, mx_prefix = 'mx') => {
  const zone = domainClean(domain)
  if (!zone || !zone.includes('.')) throw new Error('Valid domain is required')
  const prefix = domainClean(mx_prefix)
  if (!LABEL_RE.test(prefix)) throw new Error('Invalid mx prefix: ' + mx_prefix)
  const out = []
  host_rows.forEach((row, idx) => {
    const ptr = prefix + String(idx + 1) + '.' + zone,
      v4 = row[HOST_IPV4],
      v6 = row[HOST_IPV6]
    if (v4) out.push([v4, ptr, row[HOST_NAME] || ''])
    if (v6) out.push([v6, ptr, row[HOST_NAME] || ''])
  })
  return out
}

const cli = async () => {
  const argv = yargs(hideBin(process.argv))
    .usage('Usage: $0 <list|sync> [options]')
    .command('list', 'List current Contabo PTR records')
    .command('sync', 'Idempotently sync Contabo PTR records to mx<N>.<domain>')
    .option('contabo-conf', {
      describe: 'Module path under ops/conf/cloud/contabo/',
      type: 'string',
      default: 'jssite.js'
    })
    .option('domain', {
      describe: 'Mail domain (e.g. anydb.run)',
      type: 'string',
      default: 'anydb.run'
    })
    .option('mx-prefix', {
      describe: 'MX hostname prefix',
      type: 'string',
      default: 'mx'
    })
    .option('host', {
      describe: 'Host name from ops/conf/HOST.js (repeatable)',
      type: 'array'
    })
    .option('ttl', {
      describe: 'PTR TTL in seconds',
      type: 'number',
      default: 3600
    })
    .option('dry-run', {
      describe: 'Print planned PTR changes without calling PUT/POST',
      type: 'boolean',
      default: false
    })
    .demandCommand(1)
    .strict()
    .help()
    .parseSync()

  if (!Number.isInteger(argv.ttl) || argv.ttl < 1) {
    throw new Error('Invalid --ttl: expected positive integer')
  }

  const cmd = String(argv._[0]),
    conf_rel = contaboConfPath(argv.contaboConf),
    conf_mod = await import('conf/cloud/contabo/' + conf_rel),
    token = await contaboTokenGet(conf_mod.default),
    cur_li = await contaboPtrList(token)

  if (cmd === 'list') {
    for (const row of cur_li) {
      console.log(row.ip + ' -> ' + row.ptr + ' (ttl ' + row.ttl + ')')
    }
    return
  }

  if (cmd !== 'sync') throw new Error('Unknown command: ' + cmd)
  const host_li = (argv.host ?? []).map(String)
  if (!host_li.length) throw new Error('At least one --host is required')
  const { hostLiResolve } = await import('../../nix/lib/host.js'),
    rows = hostLiResolve(host_li),
    target_li = targetLiFromHosts(rows, argv.domain, argv.mxPrefix),
    plan_li = ptrPlanBuild(cur_li, target_li, argv.ttl)

  let changed = 0
  for (const item of plan_li) {
    if (item.action === 'noop') {
      console.log('[noop] ' + item.ip + ' -> ' + item.ptr)
    } else {
      changed++
      console.log(
        (argv.dryRun ? '[dry-run:' : '[') +
          item.action +
          '] ' +
          item.ip +
          ': ' +
          (item.prev || '<none>') +
          ' -> ' +
          item.ptr +
          ' (ttl ' +
          item.ttl +
          ')'
      )
    }
  }
  if (argv.dryRun) {
    console.log('[dry-run] ' + changed + ' PTR records pending')
    return
  }
  const done_li = await contaboPtrApply(token, plan_li)
  console.log('Synced ' + done_li.length + ' PTR records')
}

if (import.meta.main) {
  await cli()
}
