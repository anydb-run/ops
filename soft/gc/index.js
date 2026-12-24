#!/usr/bin/env bun
import config from 'conf/s3dist/site.js'
import { MIN_PER_DAY } from 'lib/time/nowMin.js'
import { parseArgs } from 'node:util'
import load from '../../tool/lib/site/load.js'
import open from '../../npm/site/db.js'
import { bucketAccess } from '../../npm/site/key.js'
import { requestNew } from '../../npm/site/origin.js'
import run from './run.js'

const {
    values: { force },
    positionals: [host]
  } = parseArgs({
    options: { force: { type: 'boolean' } },
    allowPositionals: true
  }),
  IDLE_DAYS = 30,
  site = config.find(([name]) => name === host)
if (!site) throw Error('Expected a configured publishing site')

const [, cdn] = site,
  site_li = await load(),
  db = await open()
try {
  const age = force ? 0 : IDLE_DAYS * MIN_PER_DAY
  for (const name of [host, cdn]) {
    const [, , , , , [, endpoint]] = site_li.find(
        ([domain]) => domain === name
      ),
      [region, keys] = await bucketAccess(endpoint),
      [done, failed] = await run(
        db,
        endpoint,
        requestNew(endpoint, region, keys),
        age
      )
    console.log(name, '已确认回收', done, '待复核', failed)
    if (failed) process.exitCode = 1
  }
} finally {
  await db.close()
}
