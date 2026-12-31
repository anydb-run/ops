import { pgOne } from 'lib/db/pg.js'
import { confTargetLi } from './HOST.js'

export const monitorConfig = (conf) => JSON.stringify(confTargetLi(conf))

export default async (sql, conf) => {
  const [state] = await pgOne(sql, 'SELECT monitor.view_state($1::jsonb)', [
    monitorConfig(conf)
  ])
  return state
}
