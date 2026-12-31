import certConfig from '../cert.js'
import sha256Hex from 'lib/crypto/sha256Hex.js'
import api from 'lib/cloud/cloudflare/api.js'
import { configLoad } from 'lib/conf.js'
import load, { SITE_LINE_LI, SITE_ZONE, certSite } from '../load.js'
import { EDGE_ONE } from 'conf/site/_.js'
import { cloudOpen } from './edge.js'

// Keep server certificate credentials out of the Worker bundle and database.
export const cleanupConfig = async (sites, read = configLoad) => {
  const accounts = new Map(),
    scopes = [],
    seen = new Set()
  for (const site of sites) {
    const lines = site[SITE_LINE_LI],
      zone = site[SITE_ZONE]
    for (const [domain, , kind, auto, file] of lines) {
      if (kind !== EDGE_ONE || auto !== true || domain.startsWith('*.'))
        continue
      const scope = JSON.stringify([file, zone, domain])
      if (seen.has(scope)) continue
      seen.add(scope)
      if (!accounts.has(file)) {
        const { default: credential } = await read(file)
        if (!Array.isArray(credential) || !credential[0] || !credential[1])
          throw Error('Invalid EdgeOne cleanup account')
        accounts.set(file, [accounts.size, credential])
      }
      scopes.push([accounts.get(file)[0], zone, domain])
    }
  }
  return [[...accounts.values()].map(([, credential]) => credential), scopes]
}

export default async (account) => {
  const sites = await load(),
    files = new Set(
      sites
        .filter(certSite)
        .map(([, , , file]) => file)
        .filter(Boolean)
    )
  const zones = {},
    cleanup = await cleanupConfig(sites),
    { default: acme } = await import('conf/cert/FREESSL.js'),
    { default: hosts } = await import('conf/HOST.js'),
    config = [await certConfig(sites), acme, hosts]
  for (const file of files) {
    const { ACCOUNT } = await configLoad(file),
      { CF_ID, CF_MAIL, CF_GLOBAL_KEY } = await configLoad(ACCOUNT),
      [, zone, , , id] = await cloudOpen(file)
    if (!CF_MAIL || !CF_GLOBAL_KEY || CF_ID !== account)
      throw new Error('Check the Worker and Cloudflare SaaS account')
    zones[zone] = [id, CF_MAIL, CF_GLOBAL_KEY]
  }

  return secretBinder(account, [
    ['OPS_CONFIG', config],
    ['CERT_CLEAN', cleanup],
    ['CF_SAAS', zones]
  ])
}

// Update all scopes in one version. On first deployment there is no script yet.
export const secretBinder = (account, entries, request = api) => {
  const secrets = Object.fromEntries(
    entries.map(([name, data]) => {
      const text = JSON.stringify(data)
      if (new TextEncoder().encode(text).length > 5120)
        throw Error(name + ' exceeds secret size limit')
      return [name, { name, text, type: 'secret_text' }]
    })
  )
  return async (token, worker, refresh) => {
    const path =
        '/accounts/' + account + '/workers/scripts/' + worker + '/secrets',
      digest = await sha256Hex(JSON.stringify([path, secrets])),
      state = Bun.file(
        import.meta.dirname + '/../../../../cf/ops/.wrangler/secrets.digest'
      ),
      update = async () => {
        await request(token, path + '-bulk', 'PATCH', { secrets })
        await Bun.write(state, digest)
      }
    let bound
    try {
      bound = await request(token, path)
    } catch (err) {
      if (err.status === 404 && err.apiCode === 10007) return update
      throw err
    }
    if (
      !refresh &&
      Object.keys(secrets).every((name) =>
        bound.some((item) => item.name === name)
      ) &&
      (await state.exists()) &&
      (await state.text()) === digest
    )
      return
    await update()
  }
}
