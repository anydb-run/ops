import OPS from '_/db/pg/OPS.js'
import nowMin, { MIN_PER_DAY } from 'lib/time/nowMin.js'
import config from './config.js'

const isolated = async (name, task) => {
    try {
      await task()
    } catch {
      console.error('cron ' + name + ' failed')
    }
  },
  CLEAN_MINUTE = 17

export default async (controller, env) => {
  const ms = controller.scheduledTime,
    [sites, saas, acme, hosts] = config(env.OPS_CONFIG),
    pending = [
      isolated('database', () =>
        OPS(async (sql) => {
          await Promise.all([
            isolated('monitor', async () => {
              const { pingCronRun } = await import('./monitor/ping.js')
              await pingCronRun(ms, sql, undefined, hosts)
            }),
            isolated('cert', async () => {
              const { certCronLazy } = await import('./cert/cron.js')
              await certCronLazy(sql, ms, env.CF_SAAS, sites, saas, acme)
            })
          ])
        })
      )
    ]
  if (nowMin(ms) % MIN_PER_DAY === CLEAN_MINUTE)
    pending.push(
      isolated('cleanup', async () => {
        const { default: cleanup } = await import('./cert/cdn/cleanup.js')
        await cleanup(ms, env.CERT_CLEAN, sites)
      })
    )
  await Promise.all(pending)
}
