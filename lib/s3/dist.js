import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import manifest from './manifest.js'

const domain = (url) => {
    const { hostname } = new URL(url)
    if (url !== 'https://' + hostname) throw Error('Expected an HTTPS origin')
    return hostname
  },
  configLoad = async (cwd) => {
    const path = join(cwd, '.webc-dist.js')
    if (!(await Bun.file(path).exists())) throw Error('Missing .webc-dist.js')
    return (await import(await realpath(path))).default
  }

export default async (cwd, release, args = process.argv.slice(2)) => {
  const {
      values: { 'dry-run': dry_run }
    } = parseArgs({ args, options: { 'dry-run': { type: 'boolean' } } }),
    [url, compile, prefix] = release(cwd),
    host = domain(url)
  if (!prefix) throw Error('Set s3.prefix in site/site.nt')
  const cdn = domain(prefix.replace(/\/$/, '')),
    build = compile.bind(null, 'https://' + cdn + '/')
  if (cdn === host) throw Error('Use a separate asset origin')
  if (dry_run) {
    const [asset_li, page_li, hash] = manifest(await build())
    console.log(
      host,
      cdn,
      '本地构建完成，未上传',
      asset_li.length,
      '个资源，',
      page_li.length,
      '个主站对象',
      hash
    )
    return
  }
  const config = await configLoad(cwd)
  if (config.host !== host || config.cdn !== cdn)
    throw Error('站点与 .webc-dist.js 中的主站或资源域名不一致')
  if (config.publish) return config.publish(host, cdn, build)
  const { default: publish } = await import('./publish.js')
  return publish(host, cdn, build, config.asset, config.page)
}
