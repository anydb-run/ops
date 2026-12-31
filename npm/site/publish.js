import { concurrency } from '@webc.site/s3'
import open from './db.js'
import report, { BUILD, DB, S3 } from '@webc.site/s3/report.js'
import send from './send.js'
import storage from './storage.js'

const prepare = async (pool, build, phase) => {
  const warm = async () => {
      phase(DB, '连接数据库')
      await pool.connect()
      phase(DB)
    },
    compile = async () => {
      phase(BUILD, '构建站点')
      const output = await build((label, n) =>
        phase(BUILD, n ? label + ' · ' + n : label)
      )
      phase(BUILD)
      return output
    },
    [connection, result] = await Promise.allSettled([warm(), compile()])
  if (result.status === 'rejected') throw result.reason
  if (connection.status === 'rejected') throw connection.reason
  return result.value
}

export default async (host, cdn, build) => {
  await using scope = new AsyncDisposableStack()
  const parallel = concurrency(Number(process.env.S3_CONCURRENCY ?? 48)),
    [uploaded, finish, observer, close] = report(
      host,
      cdn,
      console.log,
      parallel
    ),
    [phase] = observer
  scope.defer(close)
  const [endpoint_li, provider_li, connect] = await storage(
      host,
      cdn,
      phase.bind(null, S3)
    ),
    pool = await open(scope)
  console.log('正在发布 ' + host)
  const output = await prepare(pool, build, phase),
    changes = await send(
      pool,
      host,
      output,
      endpoint_li,
      parallel,
      provider_li,
      connect,
      uploaded,
      observer
    )
  finish(changes)
  if (changes) console.log('缓存刷新和公网回读已交给后台处理')
}
