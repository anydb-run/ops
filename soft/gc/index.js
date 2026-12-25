#!/usr/bin/env bun
import { parseArgs } from 'node:util'
import { BinSet } from '@3-/binset'
import config from 'conf/s3dist/site.js'
import load from '../../tool/lib/site/load.js'
import { bucketAccess } from '../../npm/site/key.js'
import { listObjects, requestNew } from '../../npm/site/origin.js'
import signed from '../../npm/site/page.js'
import { snapKey, snapKeysInto } from '../../npm/site/snap.js'
import run from './run.js'

const {
    values: { force },
    positionals: [host]
  } = parseArgs({
    options: { force: { type: 'boolean' } },
    allowPositionals: true
  }),
  IDLE_MS = 30 * 86400 * 1000,
  site = config.find(([name]) => name === host)
if (!site) throw Error('Expected a configured publishing site')

const [, cdn] = site,
  site_li = await load(),
  endpointOf = (name) => {
    const [, , , , , [, endpoint]] = site_li.find(([domain]) => domain === name)
    return endpoint
  },
  reader_map = new Map(),
  live_keys = new BinSet()

try {
  for (const [site_host, site_cdn] of config) {
    const asset_endpoint = endpointOf(site_cdn)
    if (!reader_map.has(asset_endpoint)) {
      const [region, keys] = await bucketAccess(asset_endpoint)
      reader_map.set(asset_endpoint, signed(asset_endpoint, region, keys)[1])
    }
    const buf = await reader_map.get(asset_endpoint)(snapKey(site_host))
    snapKeysInto(buf, live_keys)
  }
  const cutoff_ms = force ? 0 : Date.now() - IDLE_MS
  for (const name of [host, cdn]) {
    const endpoint = endpointOf(name),
      [region, keys] = await bucketAccess(endpoint),
      [done, failed] = await run(
        endpoint,
        () => listObjects(endpoint, region, keys),
        requestNew(endpoint, region, keys),
        live_keys,
        cutoff_ms
      )
    console.log(name, '已确认回收', done, '待复核', failed)
    if (failed) process.exitCode = 1
  }
} finally {
  live_keys.free()
}
