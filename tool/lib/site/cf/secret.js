import sha256Hex from 'lib/crypto/sha256Hex.js'
import api from '_/lib/api.js'
import load, { certSite, configLoad } from '../load.js'
import { cloudOpen } from './edge.js'

// Workers never return secret values. Keep only a digest of the last successful update.
export default async (token, account, worker, refresh) => {
  const files = new Set(
    (await load())
      .filter(certSite)
      .map(([, , , file]) => file)
      .filter(Boolean)
  )
  if (!files.size) return
  const path =
      '/accounts/' + account + '/workers/scripts/' + worker + '/secrets',
    name = 'CF_SAAS',
    zones = {}
  for (const file of files) {
    const { ACCOUNT } = await configLoad(file),
      { CF_ID, CF_MAIL, CF_GLOBAL_KEY } = await configLoad(ACCOUNT),
      [, zone, , , id] = await cloudOpen(file)
    if (!CF_MAIL || !CF_GLOBAL_KEY || CF_ID !== account)
      throw new Error('Check the Worker and Cloudflare SaaS account')
    zones[zone] = [id, CF_MAIL, CF_GLOBAL_KEY]
  }
  const text = JSON.stringify(zones),
    digest = await sha256Hex(text),
    state = Bun.file(
      import.meta.dirname + '/../../../../cf/ops/.wrangler/saas.digest'
    )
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
  console.log('Cloudflare SaaS secret bound')
}
