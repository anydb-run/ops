import { existsSync } from 'node:fs'
import { join } from 'node:path'
import $ from './zx.js'

const SCP_URL_RE = /^([^@]+@[^:]+):(.+)$/,
  CONF_DIR_NAME = 'conf',
  CONF_ST_CLONED = 1,
  CONF_ST_PULLED = 2,
  repoPathTrim = (raw_path) =>
    raw_path.replace(/^\/+|\/+$/g, '').replace(/\.git$/, ''),
  confSshUrl = (origin_url) => {
    const trimmed = String(origin_url ?? '').trim(),
      scp_match = SCP_URL_RE.exec(trimmed)
    if (scp_match) {
      const repo_path = repoPathTrim(scp_match[2])
      if (!repo_path) throw new Error('invalid origin url: ' + trimmed)
      return scp_match[1] + ':' + repo_path + '.conf.git'
    }
    const url = new URL(trimmed),
      repo_path = repoPathTrim(url.pathname)
    if (
      url.protocol !== 'ssh:' &&
      url.protocol !== 'https:' &&
      url.protocol !== 'http:'
    ) {
      throw new Error('unsupported origin protocol: ' + url.protocol)
    }
    if (!repo_path || !url.hostname) {
      throw new Error('invalid origin url: ' + trimmed)
    }
    if (url.protocol === 'ssh:') {
      const user = url.username || 'git'
      if (url.port) {
        return (
          'ssh://' +
          user +
          '@' +
          url.hostname +
          ':' +
          url.port +
          '/' +
          repo_path +
          '.conf.git'
        )
      }
      return user + '@' + url.hostname + ':' + repo_path + '.conf.git'
    }
    return 'git@' + url.hostname + ':' + repo_path + '.conf.git'
  },
  originUrlRead = async (root_dir) =>
    (await $({ cwd: root_dir, quiet: true })`git remote get-url origin`)
      .text()
      .trim(),
  confRepoSync = async (root_dir) => {
    const conf_dir = join(root_dir, CONF_DIR_NAME)
    if (existsSync(join(conf_dir, '.git'))) {
      await $({ cwd: conf_dir })`git pull`
      return CONF_ST_PULLED
    }
    if (existsSync(conf_dir)) {
      throw new Error('conf directory exists without .git: ' + conf_dir)
    }
    const conf_url = confSshUrl(await originUrlRead(root_dir))
    await $({ cwd: root_dir })`git clone ${conf_url} ${CONF_DIR_NAME}`
    return CONF_ST_CLONED
  },
  depsInstall = async (root_dir) => {
    await $({ cwd: root_dir })`bun i`
  },
  miseTrust = async (root_dir) => {
    if (!Bun.which('mise')) return
    await $({ cwd: root_dir, nothrow: true })`mise trust`
  }

export const opsInit = async (root_dir) => {
  const status = await confRepoSync(root_dir)
  await depsInstall(root_dir)
  await miseTrust(root_dir)
  return status
}
