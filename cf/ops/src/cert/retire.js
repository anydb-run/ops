import { pgE } from 'lib/db/pg.js'

// All callers hold the cert job lock in the same transaction.
export const retireOrder = (tx, cert_job_id) =>
  pgE(tx, 'SELECT cert.retire_order($1)', [cert_job_id])
