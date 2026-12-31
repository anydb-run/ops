import pgConnUrl from 'lib/db/pgConnUrl.js'
import { SQL } from 'bun'
import origin from 'conf/cloud/tidb/pg/s3dist.js'
import tunnel from 'lib/db/pgTunnel.js'

export default async (scope) => {
  const { ssh, ...conn } = origin
  if (ssh) {
    const [port, close] = await tunnel(ssh, conn.host, conn.port ?? 5432)
    scope.defer(close)
    conn.host = '127.0.0.1'
    conn.port = port
  }
  const db = new SQL(pgConnUrl(conn), { max: 1 })
  scope.defer(() => db.close({ timeout: 2 }))
  return db
}
