import { OPS_BINDING } from '../_/db/pg/binding.js'

export default {
  cron: '* * * * *',
  hyperdrive: {
    binding: OPS_BINDING,
    name: 'ops-pg',
    conf: 'cloud/tidb/pg/ops.js'
  }
}
