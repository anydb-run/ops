const monitorRun = async (scheduled_time, sql) => {
    const { pingCronRun } = await import('./monitor/ping.js')
    await pingCronRun(scheduled_time, sql)
  },
  certRun = async (scheduled_time, secret, ctx, sql) => {
    const { certCronLazy } = await import('./cert/cron.js')
    return await certCronLazy(scheduled_time, secret, ctx, sql)
  },
  cdnRun = async (scheduled_time, sql) => {
    const { cdnCronLazy } = await import('./cert/cdn/cron.js')
    return await cdnCronLazy(scheduled_time, sql)
  },
  cleanupRun = async (time, secret, sql) => {
    try {
      const { default: cleanup } = await import('./cert/cdn/cleanup.js')
      await cleanup(sql, time, secret ? JSON.parse(secret) : [[], []])
    } catch {
      throw Error('Certificate cleanup failed')
    }
  },
  flatRun = async (sql) => {
    const { flatTick } = await import('./flat/cron.js')
    await flatTick(sql)
  },
  dnsRun = async (min, sql) => {
    const { default: run } = await import('./cert/challenge.js')
    await run(min, sql)
  }

// One connection per tick: the tasks share the serialized handle.
export default async (controller, env, ctx) => {
  const scheduled_time = controller.scheduledTime,
    min = Math.floor(scheduled_time / 60000),
    { default: OPS } = await import('_/db/pg/OPS.js')
  await OPS(async (sql) => {
    const task_li = [
        ['monitor', monitorRun(scheduled_time, sql)],
        ['cert', certRun(scheduled_time, env.CF_SAAS, ctx, sql)],
        ['cdn', cdnRun(scheduled_time, sql)],
        ['dns', dnsRun(min, sql)],
        ['flat', flatRun(sql)],
        ...(min % 1440 === 17 || (env.CERT_CLEAN && min % 5 === 0)
          ? [['cleanup', cleanupRun(scheduled_time, env.CERT_CLEAN, sql)]]
          : [])
      ],
      res_li = await Promise.allSettled(task_li.map(([, p]) => p))
    res_li.forEach((res, idx) => {
      const label = task_li[idx][0]
      if (res.status === 'rejected') {
        console.error('cron ' + label + ' failed: ' + res.reason.message)
        return
      }
      console.log('cron ' + label + ' ok')
    })
  })
}
