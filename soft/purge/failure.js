import { pgQ } from 'lib/db/pg.js'
import { pathEncode } from 'lib/http/rfc3986.js'
import { EDGE_CF_SAAS, EDGE_ESA, EDGE_ONE } from 'conf/site/_.js'
import pgWait from '../lib/bun/pgWait.js'

const PROVIDER = new Map([
    [EDGE_CF_SAAS, 'Cloudflare'],
    [EDGE_ONE, 'EdgeOne'],
    [EDGE_ESA, 'ESA']
  ]),
  STAGE = ['origin', 'submit', 'edge'],
  REASON = ['', 'STALE', 'UNAVAILABLE', 'INVALID', 'SUBMIT', 'LIMIT'],
  SAMPLE_LIMIT = 3,
  // Never copy an SDK message, signed URL or arbitrary error code into the journal.
  KNOWN = new Set([
    'LimitExceeded.DailyQuota',
    'LimitExceeded.BatchQuota',
    'LimitExceeded.PackNotAllow',
    'IncompletePurge',
    'InvalidParameter.DomainNotFound',
    'InvalidParameter.ParameterError',
    'InvalidParameter.Target',
    'InvalidParameter.TaskNotGenerated',
    'UnauthorizedOperation.CamUnauthorized',
    'UnauthorizedOperation.NoPermission',
    'InternalError.QuotaSystem',
    'QuotaExceeded',
    'AuthFailure',
    'UnauthorizedOperation',
    'RequestLimitExceeded',
    'InvalidParameter'
  ])

export const submitReason = (err) => {
  if (KNOWN.has(err?.code)) return err.code
  if (Number.isInteger(err?.status) && err.status >= 400 && err.status < 600)
    return 'HTTP_' + err.status
  return 'SUBMIT'
}

// Read persisted state only after the receipt has committed. Group a large
// outage by reason and include a few paths instead of flooding journald.
export default async (db, host, cdn, receipts, reasons, previous) => {
  const ids = receipts
    .filter(([, , code]) => code > 0 && code < 6)
    .map(([id]) => id)
  if (!ids.length) return
  const source = cdn ? 'readback_task' : 'purge_task',
    by_id = new Map(previous.map((row) => [row[0], row])),
    rows = await pgWait(
      pgQ(
        db,
        'select id::text,attempt,err,next_ts::text from ' +
          source +
          ' where id=any($1::text::bigint[]) and ticket=0 and err<>0 and (attempt>=2 or next_ts is null)',
        ['{' + ids.join(',') + '}']
      )
    ),
    groups = new Map()
  for (const [id, attempt, code, next] of rows) {
    // A stale edge can transition back to submission in the same receipt.
    const [, , phase, kind, raw] = by_id.get(id),
      path = cdn ? kind : raw,
      key = [
        'host=' + (cdn && phase ? cdn : host),
        'stage=' + (cdn ? 'readback' : STAGE[phase]),
        'provider=' + (cdn ? 'public' : (PROVIDER.get(kind) ?? kind)),
        'reason=' + (reasons?.get(id) ?? REASON[code]),
        'attempt=' + attempt,
        next
          ? 'retry_at=' + new Date(Number(next) * 1000).toISOString()
          : 'stopped'
      ].join(' ')
    if (!groups.has(key)) groups.set(key, [0, []])
    const group = groups.get(key)
    if (++group[0] <= SAMPLE_LIMIT) group[1].push(id + ':' + pathEncode(path))
  }
  for (const [key, [count, samples]] of groups)
    console.warn(
      'purge.failure',
      key,
      'count=' + count,
      'tasks=' + samples.join(',')
    )
}
