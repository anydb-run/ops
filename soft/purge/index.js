import service from '../lib/bun/service.js'
import { subscribed } from '../lib/bun/pgWatch.js'
import { CHANNEL, plan, step } from './queue.js'
import siteOpen from './site.js'
import run from './run.js'
import watch from './watch.js'

const check = async (db, site_li) => {
    const site_map = await siteOpen(site_li, db),
      host_li = [...site_map.keys()]
    await subscribed(
      db,
      CHANNEL,
      () => {},
      async () => {
        await step(db, host_li[0], [], 0, true)
        await plan(db, host_li)
      }
    )
    for (const [, edgeMap] of site_map.values())
      for (const [addresses] of edgeMap().values()) await addresses('/')
  },
  start = async (db, site_li, signal) => {
    const site_map = await siteOpen(site_li, db),
      processSite = async (host, priority) => {
        const [origin, edgeMap] = site_map.get(host),
          [done, failed] = await run(
            db,
            host,
            origin,
            edgeMap(),
            undefined,
            priority,
            signal
          )
        if (done)
          console.log(
            host,
            priority ? 'entry' : 'pages',
            'results',
            done,
            'failed',
            failed
          )
        return done
      }
    await watch(db, [...site_map.keys()], processSite, signal)
  }

await service('Purge', check, start, true)
