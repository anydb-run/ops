import { resolve } from 'node:path'
import config from 'conf/s3dist/site.js'
import { concurrency } from '../s3/index.js'
import open from './db.js'
import { build, siteHost } from './file_li.js'
import report, { BUILD, DB, S3 } from './report.js'
import send from './send.js'
import storage from './storage.js'

const prepare = async (pool, root, cdn, phase) => {
  const warm = async () => {
      phase(DB, '连接数据库')
      await pool.connect()
      phase(DB)
    },
    compile = async () => {
      phase(BUILD, '加载 WebC')
      const output = await build(root, cdn, (label, n) =>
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

export default async (dir, expected) => {
  const root = resolve(dir),
    parallel = concurrency(Number(process.env.S3_CONCURRENCY ?? 48)),
    host = await siteHost(root),
    row = config.find(([domain]) => domain === host)
  if (expected && expected !== host) throw Error('指定域名与 site.nt 不一致')
  if (!row) throw Error('未配置发布站点 ' + host)
  const [, cdn] = row,
    [uploaded, finish, observer, close] = report(
      host,
      cdn,
      console.log,
      parallel
    ),
    [phase] = observer,
    [endpoint_li, provider_li, connect] = await storage(
      host,
      cdn,
      phase.bind(null, S3)
    ),
    pool = await open()
  console.log('正在发布 ' + host)
  try {
    const output = await prepare(pool, root, cdn, phase),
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
  } finally {
    close()
    await pool.close({ timeout: 2 })
  }
}
