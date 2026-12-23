import CONF from 'conf/cert/DOMAIN.js'
import { CDN_CLEAN } from 'lib/cdn/provider.js'

// No job, lease or receipt. Each sweep starts from the current provider inventory.
const cleanup = async (time, [accounts, scopes], sites, connect) => {
  const tasks = []
  for (const [domain, , bindings] of sites) {
    for (const [, , , credentials, open] of bindings)
      tasks.push(() => open(...credentials)[CDN_CLEAN](time, { domain }))
  }
  if (scopes.length) {
    const { default: clean } = await import('lib/cloud/tencent/ssl/clean.js'),
      api = connect ?? (await import('lib/cloud/tencent/api.js')).default
    for (const [index, zone, domain] of scopes)
      tasks.push(() => clean(api(...accounts[index]), time, { zone, domain }))
  }
  for (const run of tasks) {
    try {
      await run()
    } catch {
      console.warn('Certificate cleanup request failed')
    }
  }
}

export default cleanup

export const sweep = (time, secret) =>
  cleanup(time, secret ? JSON.parse(secret) : [[], []], CONF)
