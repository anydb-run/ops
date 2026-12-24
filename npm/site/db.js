import pgConnUrl from 'lib/db/pgConnUrl.js'
import { SQL } from 'bun'
import origin from 'conf/cloud/tidb/pg/s3dist.js'
import tunnel from 'lib/db/pgTunnel.js'

export default async () => {
  const { ssh, ...conn } = origin
  if (!ssh) return new SQL(pgConnUrl(conn), { max: 1 })
  const [local_port, close] = await tunnel(ssh, conn.host, conn.port ?? 5432),
    db = new SQL(pgConnUrl({ ...conn, host: '127.0.0.1', port: local_port }), {
      max: 1
    }),
    dbClose = db.close.bind(db)
  db.close = async (...arg_li) => {
    try {
      await dbClose(...arg_li)
    } finally {
      close()
    }
  }
  return db
}
