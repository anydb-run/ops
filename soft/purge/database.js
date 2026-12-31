import origin from 'conf/cloud/tidb/pg/s3dist.js'
import { PASSWORD } from 'conf/s3dist/purge.js'
import database from '../lib/bun/database.js'

export default (init) =>
  database(
    init,
    origin,
    'ops_purge_runner',
    PASSWORD,
    import.meta.dirname + '/../../npm/site/pg.sql',
    async (tx) => {
      await tx`GRANT SELECT (id,host) ON site TO ops_purge_runner`
      await tx`GRANT SELECT,UPDATE,DELETE ON purge_task TO ops_purge_runner`
      await tx`GRANT SELECT,INSERT,UPDATE,DELETE ON readback_task TO ops_purge_runner`
      await tx`GRANT USAGE ON SEQUENCE readback_task_id_seq TO ops_purge_runner`
      await tx`GRANT EXECUTE ON FUNCTION readback_step(text,jsonb,integer) TO ops_purge_runner`
      await tx`GRANT USAGE ON SEQUENCE purge_ticket_seq TO ops_purge_runner`
      await tx`GRANT EXECUTE ON FUNCTION purge_ready(bigint,text,smallint,smallint),purge_plan(jsonb),purge_step(text,jsonb,integer,boolean) TO ops_purge_runner`
      await tx`GRANT EXECUTE ON FUNCTION purge_scope(jsonb,smallint),purge_cover(smallint,bigint[]) TO ops_purge_runner`
    }
  )
