import { resolve } from 'node:path'
import config from 'conf/s3dist/site.js'
import { concurrency } from '../s3/index.js'
import open from './db.js'
import { build, siteHost } from './file_li.js'
import report, { BUILD, DB, S3 } from './report.js'
import send from './send.js'
import storage from './storage.js'

const codeOf = (error, fallback) =>
    typeof error?.code === 'string' && /^[A-Z0-9_]{2,48}$/.test(error.code)
      ? error.code
      : fallback,
  failure = (error) => {
    if (/^S3 (write|check) failed /.test(error?.message))
      return Bun.stripANSI(error.message).replace(/\p{Cc}/gu, ' ')
    if (
      error?.message === 'Invalid S3 credentials' ||
      error?.message === 'Cannot read S3 credentials'
    )
      return '请检查桶的上传凭据文件及其格式'
    if (error?.message?.includes('Resume the incomplete release first'))
      return '存在未完成的发布，请用原版本续传'
    if (error?.message?.includes('Publication already running'))
      return '已有发布正在进行'
    if (error?.message === 'Too many language destinations')
      return '语言入口列表超出发布限制'
    if (error?.message === 'Too many CDN providers')
      return 'CDN 平台数量超出发布限制'
    if (error?.message === 'Unknown CDN') return '存在未支持的 CDN 平台'
    if (error?.message === 'Oversized manifest entry')
      return '单个文件的清单记录超出批次限制'
    if (error?.code === 'ERR_POSTGRES_SERVER_ERROR') {
      const state = String(error.errno),
        name = error.where?.match(/\bdist_[a-z_]+\b/)?.[0]
      return (
        'PostgreSQL ' +
        (/^[A-Z0-9]{5}$/.test(state) ? state : '') +
        (name ? ' · ' + name : '')
      )
    }
    return codeOf(error, '请检查发布配置和数据库连接')
  },
  prepare = async (pool, root, cdn, phase) => {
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
    if (connection.status === 'rejected')
      throw Error(
        '连接 PostgreSQL 失败 · ' +
          codeOf(connection.reason, '请检查网络与配置')
      )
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
    const output = await prepare(pool, root, cdn, phase)
    try {
      const changes = await send(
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
    } catch (error) {
      throw Error('发布失败 ' + host + ' · ' + failure(error))
    }
  } finally {
    close()
    await pool.close({ timeout: 2 })
  }
}
