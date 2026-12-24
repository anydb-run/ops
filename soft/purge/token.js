#!/usr/bin/env bun
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { CF_CACHE } from 'conf/s3dist/purge.js'
import { EDGE_CF_SAAS } from 'conf/site/_.js'
import site_li from 'conf/s3dist/site.js'
import load from '../../tool/lib/site/load.js'
import errorCode from '../lib/bun/errorCode.js'
import cloudflare from './cloudflare.js'

const zoneFile = async () => {
    const all = await load(),
      file_set = new Set()
    for (const [host] of site_li) {
      const [, , , , line_li] = all.find(([name]) => name === host)
      for (const [name, , kind, , file] of line_li)
        if (name === host && kind === EDGE_CF_SAAS) file_set.add(file)
    }
    if (file_set.size !== 1) throw Error('Expected a shared purge zone')
    return file_set.values().next().value
  },
  save = async (zone, token) => {
    await mkdir(dirname(CF_CACHE), { recursive: true, mode: 0o700 })
    await writeFile(CF_CACHE, Buffer.from(JSON.stringify([zone, token])), {
      mode: 0o600,
      flag: 'wx'
    })
  }

try {
  await cloudflare(await zoneFile(), save)
  console.log('Purge token ready')
} catch (err) {
  console.error(
    'Token provisioning stopped',
    errorCode(err),
    Number.isInteger(err?.apiCode) ? err.apiCode : ''
  )
  process.exitCode = 1
}
