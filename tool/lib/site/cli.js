import { parseArgs } from 'node:util'
import deploy, { DEPLOY_PENDING, DEPLOY_SKIP } from './deploy.js'
import load, { SITE_ESA, SITE_HOST } from './load.js'

export default async (esa_only = false) => {
  const {
    positionals: args,
    values: { apply, wait }
  } = parseArgs({
    options: {
      apply: { type: 'boolean', default: false },
      wait: { type: 'boolean', default: false }
    },
    allowPositionals: true
  })
  if (wait && (!apply || esa_only))
    throw Error('Use --wait with a site and --apply')
  if (args.length > 1 || (!args.length && apply))
    throw new Error('Expected a site domain with --apply')
  const sites = await load(),
    selected = sites.filter(
      (site) =>
        (!args.length || args[0] === site[SITE_HOST]) &&
        (!esa_only || site[SITE_ESA])
    )
  if (!selected.length) throw new Error('No matching site')
  for (const site of selected) {
    try {
      const status = await deploy(sites, site, apply, esa_only, wait)
      if (status === DEPLOY_SKIP) continue
      if (status === DEPLOY_PENDING) {
        if (apply) process.exitCode = 2
        return
      }
      console.log(apply ? 'Site deployment complete' : 'Site preview complete')
    } catch (err) {
      console.error(
        err.message.startsWith('Cloudflare API')
          ? 'Cloudflare API ' +
              err.status +
              ' (' +
              (err.apiCode ?? 'unknown') +
              ')'
          : (err.code ??
              (err.message.startsWith('Huawei DNS')
                ? 'DNS request failed'
                : err.message))
      )
      process.exitCode = 1
    }
  }
}
