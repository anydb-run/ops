import { basename } from 'node:path'
import {
  ACTION_REDIRECT,
  ACTION_STATIC,
  APEX,
  WILDCARD,
  EDGE_ESA,
  EDGE_CF_SAAS
} from 'conf/site/_.js'
import { LINE_DEFAULT, LINE_LI } from 'conf/cloud/huawei/dns.js'
import { routineName } from '../esa/routine.js'

const ROOT = import.meta.dirname + '/../../../conf',
  DOMAIN =
    /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
  PATH = /^[a-zA-Z0-9_][\w.-]*\.js$/,
  check = (value, msg) => {
    if (!value) throw new Error(msg)
  },
  fileCheck = (path, prefix) => {
    check(
      path.startsWith(prefix) && PATH.test(path.slice(prefix.length)),
      'Invalid site reference'
    )
  }

export const configLoad = (file) => import(ROOT + '/' + file),
  siteFiles = (cwd) => {
    const file_li = Array.from(new Bun.Glob('*.js').scanSync({ cwd }))
      .filter((file) => file !== '_.js')
      .sort()
    check(file_li.length, 'No site configuration')
    for (const file of file_li)
      check(DOMAIN.test(file.slice(0, -3)), 'Invalid site filename')
    return file_li
  },
  siteConfig = (domain, [dns, routes], legacy = false) => {
    fileCheck(dns, 'cloud/huawei/global/')
    const line_li = [],
      host_set = new Set(),
      esa_set = new Set(),
      cf_set = new Set()
    let source
    for (const [host, lines, action] of routes) {
      check(!host_set.has(host), 'Duplicate host')
      host_set.add(host)
      if (host === APEX && action[0] === ACTION_STATIC) {
        source = action.slice(1)
        const [account, base, index] = source
        fileCheck(account, 's3/backblaze/')
        check(
          source.length === 3 &&
            /^https:\/\/s3\.[a-z0-9-]+\.backblazeb2\.com\/[a-z0-9][a-z0-9.-]+[a-z0-9]$/.test(
              base
            ) &&
            /^[\w-]+\.html$/.test(index),
          'Invalid B2 site'
        )
      } else
        check(
          host === WILDCARD &&
            action[0] === ACTION_REDIRECT &&
            action[1] === 301 &&
            action[2] === APEX,
          'Unsupported site action'
        )
      const seen = new Set()
      for (const [line, [kind, path]] of lines) {
        check(
          LINE_LI.includes(line) && !seen.has(line),
          'Invalid or repeated DNS line'
        )
        seen.add(line)
        if (kind === EDGE_ESA) {
          check(
            /^cloud\/aliyun\/[\w-]+\/_\.js$/.test(path),
            'Invalid ESA reference'
          )
          esa_set.add(path)
        } else {
          check(kind === EDGE_CF_SAAS && host === APEX, 'Unsupported edge')
          fileCheck(path, 'cdn/cloudflare/zone/')
          check(
            DOMAIN.test(basename(path).slice(0, -3)),
            'Invalid Cloudflare zone'
          )
          cf_set.add(path)
        }
        line_li.push([host === APEX ? domain : '*.' + domain, line, kind])
      }
      check(seen.has(LINE_DEFAULT), 'Missing default DNS line')
    }
    check(
      source &&
        esa_set.size <= 1 &&
        cf_set.size <= 1 &&
        (!legacy || esa_set.size),
      'Invalid site providers'
    )
    return [
      domain,
      dns,
      [...esa_set][0],
      [...cf_set][0],
      line_li,
      source,
      legacy
    ]
  }

export default async () => {
  const sites = [],
    names = new Set()
  for (const file of siteFiles(ROOT + '/site')) {
    const domain = file.slice(0, -3),
      { default: config, SYNC_ALIYUN_CDN: legacy } = await configLoad(
        'site/' + file
      ),
      site = siteConfig(domain, config, legacy),
      [, , esa] = site
    if (esa) {
      const key = esa + '/' + routineName(domain)
      check(!names.has(key), 'Conflicting ESA routine names')
      names.add(key)
    }
    sites.push(site)
  }
  return sites
}
