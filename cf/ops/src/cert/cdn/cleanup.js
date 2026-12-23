import { pgE, pgOne } from 'lib/db/pg.js'
import nowMin, { MIN_PER_DAY } from 'lib/time/nowMin.js'

const open = async (credential) => {
  const { default: api } = await import('lib/cloud/tencent/api.js')
  return api(...credential)
}

// A pending receipt takes precedence over another delete, even on a cold start.
export default async (sql, time, [accounts, scopes], connect = open) => {
  const min = nowMin(time)
  if (min % MIN_PER_DAY === 17) return pgE(sql, 'SELECT cert.esa_enqueue()')
  if (!scopes.length) return
  const row = await pgOne(sql, 'SELECT * FROM cert.edge_claim($1,$2::jsonb)', [
    min,
    JSON.stringify(scopes.map(([key]) => key))
  ])
  if (!row) return
  const [key, tracked, pending] = row,
    [, index, zone, domain] = scopes.find(([id]) => id === key),
    client = await connect(accounts[index]),
    { default: clean } = await import('lib/cloud/tencent/ssl/clean.js'),
    [deleted, , owned, receipt, error] = await clean(client, time, {
      domain,
      zone,
      tracked,
      pending
    }),
    delay = receipt || deleted ? 5 : MIN_PER_DAY
  await pgE(
    sql,
    `UPDATE cert.edge_cleanup SET tracked=$3::jsonb,pending=$4::jsonb,next_ts=$5
    WHERE scope=$1 AND next_ts=$2`,
    [
      key,
      min + 15,
      JSON.stringify(owned),
      receipt ? JSON.stringify(receipt) : null,
      min + delay
    ]
  )
  if (error) throw Error('Edge certificate deletion rejected')
}
