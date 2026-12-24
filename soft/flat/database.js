import origin from 'conf/cloud/tidb/pg/ops.js'
import { PASSWORD } from 'conf/flat.js'
import database from '../lib/bun/database.js'

export default (init) =>
  database(
    init,
    origin,
    'ops_flat_runner',
    PASSWORD,
    import.meta.dirname + '/pg.sql',
    async (tx) => {
      await tx`GRANT USAGE ON SCHEMA flat TO ops_flat_runner`
      await tx`GRANT SELECT,INSERT,UPDATE,DELETE ON flat.route,flat.zone,flat.source TO ops_flat_runner`
      await tx`GRANT USAGE ON ALL SEQUENCES IN SCHEMA flat TO ops_flat_runner`
      await tx`GRANT EXECUTE ON FUNCTION flat.claim(jsonb,integer,integer,integer), flat.finish(jsonb,integer) TO ops_flat_runner`
    }
  )
