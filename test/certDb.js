import { PGlite } from '@electric-sql/pglite'
import { beforeAll, afterAll, beforeEach } from 'bun:test'
import { pgQ } from 'lib/db/pg.js'
import { domainConfig } from '../cf/ops/src/cert/DOMAIN.js'
import sqlWrap from './sqlWrap.js'

export const domainSync = async (sql, conf) => {
  const [args, resolve] = domainConfig(conf)
  return resolve(
    await pgQ(sql, 'SELECT * FROM cert.domain_sync($1::jsonb,$2::jsonb)', args)
  )
}

export default () => {
  const db = new PGlite(),
    sql = sqlWrap(db),
    query = (text, args) => pgQ(sql, text, args),
    sync = (
      names = ['example.org'],
      dns = () => {},
      cdn = () => {},
      ids = [1]
    ) =>
      domainSync(
        sql,
        names.map((name) => [
          name,
          ['huawei', 'dns', 'test@example.org', ['ak', 'sk'], dns],
          ids.map((id) => ['aliyun', 'cdn', 'xvc/' + id, ['ak', 'sk'], cdn])
        ])
      )
  let reset_sql
  beforeAll(async () => {
    const ddl =
      (await Bun.file('cf/ops/src/cert/pg.sql').text()) +
      (await Bun.file('cf/ops/src/cert/cdn/pg.sql').text()) +
      (await Bun.file('cf/ops/src/cert/cf/pg.sql').text())
    await db.exec(ddl)
    await db.exec(ddl)
    await db.exec(
      'ALTER TABLE cert.domain ALTER COLUMN id RESTART WITH 9007199254740993'
    )
    const tables = await query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema='cert'"
    )
    reset_sql = 'TRUNCATE ' + tables.map(([name]) => 'cert.' + name).join(',')
  }, 20000)
  beforeEach(() => db.exec(reset_sql))
  afterAll(() => db.close())
  return [sql, query, sync, db]
}
