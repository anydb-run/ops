import sha256Hex from 'lib/crypto/sha256Hex.js'
import api from '_/lib/api.js'
import load, { certSite, configLoad } from '../load.js'
import { EDGE_ONE } from 'conf/site/_.js'
import { cloudOpen } from './edge.js'

// Keep server certificate credentials out of the Worker bundle and database.
export const cleanupConfig = async (sites, read = configLoad) => {
  const accounts = new Map(),
    scopes = []
  for (const [, , , , lines, , , , zone] of sites) {
    for (const [domain, , kind, auto, file] of lines) {
      if (kind !== EDGE_ONE || auto !== true) continue
      if (!accounts.has(file)) {
        const { default: credential, ACCOUNT } = await read(file)
        if (
          !ACCOUNT ||
          !Array.isArray(credential) ||
          !credential[0] ||
          !credential[1]
        )
          throw Error('Invalid EdgeOne cleanup account')
        accounts.set(file, [accounts.size, ACCOUNT, credential])
      }
      const [index, account] = accounts.get(file),
        key = await sha256Hex(
          JSON.stringify(['tencent', account, zone, domain])
        )
      scopes.push([key, index, zone, domain])
    }
  }
  return [[...accounts.values()].map(([, , credential]) => credential), scopes]
}

export default async (token, account, worker, refresh) => {
  const sites = await load(),
    files = new Set(
      sites
        .filter(certSite)
        .map(([, , , file]) => file)
        .filter(Boolean)
    )
  const path =
      '/accounts/' + account + '/workers/scripts/' + worker + '/secrets',
    zones = {},
    cleanup = await cleanupConfig(sites)
  await bind(
    token,
    path,
    'CERT_CLEAN',
    cleanup,
    'cleanup',
    refresh,
    cleanup[1].length === 0
  )
  if (!files.size) return
  for (const file of files) {
    const { ACCOUNT } = await configLoad(file),
      { CF_ID, CF_MAIL, CF_GLOBAL_KEY } = await configLoad(ACCOUNT),
      [, zone, , , id] = await cloudOpen(file)
    if (!CF_MAIL || !CF_GLOBAL_KEY || CF_ID !== account)
      throw new Error('Check the Worker and Cloudflare SaaS account')
    zones[zone] = [id, CF_MAIL, CF_GLOBAL_KEY]
  }
  await bind(token, path, 'CF_SAAS', zones, 'saas', refresh)
}

// Workers never return secret values. Keep only a digest of the last successful update.
const bind = async (
  token,
  path,
  name,
  data,
  filename,
  refresh,
  empty = false
) => {
  const text = JSON.stringify(data),
    digest = await sha256Hex(text),
    state = Bun.file(
      import.meta.dirname +
        '/../../../../cf/ops/.wrangler/' +
        filename +
        '.digest'
    )
  // An empty configuration must revoke a previously deployed scope.
  if (empty && !(await api(token, path)).some((item) => item.name === name))
    return
  if (
    !refresh &&
    (await state.exists()) &&
    (await state.text()) === digest &&
    (await api(token, path)).some((item) => item.name === name)
  )
    return
  await api(token, path, 'PUT', {
    name,
    type: 'secret_text',
    text
  })
  await Bun.write(state, digest)
  console.log(name + ' secret bound')
}
