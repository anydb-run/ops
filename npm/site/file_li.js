import { existsSync } from 'node:fs'
import { join } from 'node:path'

const MAX_LANDING = 512,
  MAX_LANDING_BYTES = 64 * 1024

// WebC builds itself from the workspace. Other sites use their installed package.
const webc = (root, file) => {
  const local = join(root, 'pkg/site/src', file)
  return import(
    existsSync(local) ? local : Bun.resolveSync('@webc.site/site/' + file, root)
  )
}

export const siteHost = async (root) => {
    const { confLoad } = await webc(root, 'conf.js'),
      { url } = await confLoad({ cwd: root }),
      { hostname } = new URL(url)
    if (url !== 'https://' + hostname)
      throw Error('site.nt 的 url 必须是 HTTPS 根地址')
    return hostname
  },
  build = async (root, cdn, progress) => {
    const { init } = await webc(root, 'build.js'),
      { s3, lang_li } = await init(root)
        .setMode('s3')
        .setS3Hooks(false)
        .setCdnPrefix('https://' + cdn + '/')
        .setProgress(progress)
        .build()
    return [...s3, lang_li]
  },
  landingJson = (lang_li) => {
    const json = JSON.stringify(lang_li.map((lang) => '/' + lang)),
      // PostgreSQL separates adjacent jsonb array entries with a comma and space.
      bytes = Buffer.byteLength(json) + Math.max(0, lang_li.length - 1)
    if (lang_li.length > MAX_LANDING || bytes > MAX_LANDING_BYTES)
      throw Error('Too many language destinations')
    return json
  }
