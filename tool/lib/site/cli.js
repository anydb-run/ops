import { parseArgs } from 'node:util'
import deploy from './deploy.js'
import load from './load.js'

export default async (esa_only = false) => {
  const {
    positionals: args,
    values: { apply }
  } = parseArgs({
    options: { apply: { type: 'boolean', default: false } },
    allowPositionals: true
  })
  if (args.length > 1 || (!args.length && apply))
    throw new Error('Expected a site domain with --apply')
  const sites = await load(),
    selected = sites.filter(
      ([domain, , esa]) =>
        (!args.length || args[0] === domain) && (!esa_only || esa)
    )
  if (!selected.length) throw new Error('No matching site')
  for (const site of selected) {
    try {
      if (!(await deploy(sites, site, apply, esa_only))) return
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
