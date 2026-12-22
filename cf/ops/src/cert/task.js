import { pgE, pgOne } from 'lib/db/pg.js'

// Stable task vocabulary. Names are appended, never renamed or reused.
const task_id_map = new Map()

export const CERT_ISSUE = 'cert_issue',
  CDN_SYNC = 'cdn_sync',
  DNS_CHALLENGE = 'dns_challenge',
  CF_HOSTNAME = 'cf_hostname_check',
  // task_type ids are assigned by the database; resolve once per isolate.
  taskId = async (sql, name) => {
    if (task_id_map.has(name)) return task_id_map.get(name)
    const row = await pgOne(
        sql,
        'INSERT INTO cert.task_type(name) VALUES ($1) ON CONFLICT DO NOTHING RETURNING id',
        [name]
      ),
      id = row
        ? row[0]
        : (
            await pgOne(sql, 'SELECT id FROM cert.task_type WHERE name=$1', [
              name
            ])
          )[0]
    task_id_map.set(name, id)
    return id
  },
  taskCacheClear = () => task_id_map.clear(),
  // Records a failure and returns the new attempt count.
  taskFail = async (sql, task_type_id, subject_id, err) =>
    (
      await pgOne(
        sql,
        `INSERT INTO cert.task_retry(task_type_id,subject_id,attempt,err) VALUES ($1,$2,1,$3)
      ON CONFLICT(task_type_id,subject_id) DO UPDATE SET attempt=task_retry.attempt+1,err=EXCLUDED.err
      RETURNING attempt`,
        [task_type_id, subject_id, err]
      )
    )[0],
  taskClear = (sql, task_type_id, subject_id) =>
    pgE(
      sql,
      'DELETE FROM cert.task_retry WHERE task_type_id=$1 AND subject_id=$2',
      [task_type_id, subject_id]
    ),
  // Retry rows must not outlive the work item they describe. Success and
  // exhaustion clear their own rows; this covers cancelled and purged subjects.
  taskPurge = async (sql) => {
    await pgE(
      sql,
      `DELETE FROM cert.task_retry r WHERE task_type_id=(SELECT id FROM cert.task_type WHERE name=$1)
      AND NOT EXISTS (SELECT FROM cert.cert_job j WHERE j.domain_id=r.subject_id)`,
      [CERT_ISSUE]
    )
    await pgE(
      sql,
      `DELETE FROM cert.task_retry r WHERE task_type_id=(SELECT id FROM cert.task_type WHERE name=$1)
      AND NOT EXISTS (SELECT FROM cert.cdn_job j WHERE j.cdn_id=r.subject_id)`,
      [CDN_SYNC]
    )
    await pgE(
      sql,
      `DELETE FROM cert.task_retry r WHERE task_type_id=(SELECT id FROM cert.task_type WHERE name=$1)
      AND NOT EXISTS (SELECT FROM cert.dns_job j WHERE j.record_set_id=r.subject_id)`,
      [DNS_CHALLENGE]
    )
    await pgE(
      sql,
      `DELETE FROM cert.task_retry r WHERE task_type_id=(SELECT id FROM cert.task_type WHERE name=$1)
      AND NOT EXISTS (SELECT FROM cert.cf_hostname f WHERE f.id=r.subject_id)`,
      [CF_HOSTNAME]
    )
  }
