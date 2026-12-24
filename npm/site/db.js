import pgConnUrl from 'lib/db/pgConnUrl.js'
import { SQL } from 'bun'
import origin from 'conf/cloud/tidb/pg/s3dist.js'

export default () => new SQL(pgConnUrl(origin), { max: 1 })
