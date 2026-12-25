import { existsSync } from 'node:fs'
import { join } from 'node:path'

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
  landingJson = (lang_li) => JSON.stringify(lang_li.map((lang) => '/' + lang))
