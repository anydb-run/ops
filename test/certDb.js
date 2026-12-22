import { PGlite } from '@electric-sql/pglite'
import { beforeAll, afterAll, beforeEach } from 'bun:test'
import { domainSync } from '../cf/ops/src/cert/DOMAIN.js'
import { taskCacheClear } from '../cf/ops/src/cert/task.js'
import sqlWrap from './sqlWrap.js'

export default () => {
  const db = new PGlite(),
    sql = sqlWrap(db),
    query = (text, args) => sql.unsafe(text, args).values(),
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
          ['huawei', 'dns', 'i18n.site@gmail.com', ['ak', 'sk'], dns],
          ids.map((id) => ['aliyun', 'cdn', 'xvc/' + id, ['ak', 'sk'], cdn])
        ])
      )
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
  }, 20000)
  beforeEach(async () => {
    const tables = await query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema='cert'"
    )
    await db.exec(
      'TRUNCATE ' + tables.map(([name]) => 'cert.' + name).join(',')
    )
    taskCacheClear()
  })
  afterAll(() => db.close())
  return [sql, query, sync]
}
