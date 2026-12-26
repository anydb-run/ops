import { configLoad } from 'lib/conf.js'
import { basename } from 'node:path'
import {
  ACTION_ASSET,
  ACTION_REDIRECT,
  ACTION_STATIC,
  APEX,
  WILDCARD,
  EDGE_ESA,
  EDGE_ONE,
  EDGE_CF_SAAS
} from 'conf/site/_.js'
import { LINE_CN, LINE_DEFAULT, LINE_LI } from 'conf/cloud/huawei/dns.js'
import { routineName } from 'lib/cloud/aliyun/esa/redirect.js'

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

export const certSite = ([name, , , , , , , , zone = name]) => name === zone,
  siteFiles = (cwd) => {
    const file_li = Array.from(new Bun.Glob('*.js').scanSync({ cwd }))
      .filter((file) => file !== '_.js')
      .sort()
    check(file_li.length, 'No site configuration')
    for (const file of file_li)
      check(DOMAIN.test(file.slice(0, -3)), 'Invalid site filename')
    return file_li
  },
  siteConfig = (domain, [dns, routes], legacy = false, flat = []) => {
    fileCheck(dns, 'cloud/huawei/global/')
    const line_li = [],
      host_set = new Set(),
      esa_set = new Set(),
      cf_set = new Set()
    let source, asset_host
    for (const [host, lines, action] of routes) {
      check(!host_set.has(host), 'Duplicate host')
      host_set.add(host)
      const asset = action[0] === ACTION_ASSET
      if (asset) {
        check(
          routes.length === 1 &&
            !flat.length &&
            !legacy &&
            /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host),
          'Invalid asset host'
        )
        asset_host = host + '.' + domain
      }
      if (asset || (host === APEX && action[0] === ACTION_STATIC)) {
        source = action.slice(1)
        const [account, base, index] = source
        fileCheck(account, 's3/backblaze/')
        check(
          source.length === 3 &&
            /^https:\/\/s3\.[a-z0-9-]+\.backblazeb2\.com\/[a-z0-9][a-z0-9.-]+[a-z0-9]$/.test(
              base
            ) &&
            (asset ? index === null : /^[\w-]+\.html$/.test(index)),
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
      for (const [line, [kind, path, cname]] of lines) {
        check(
          LINE_LI.includes(line) && !seen.has(line),
          'Invalid or repeated DNS line'
        )
        seen.add(line)
        if (kind === EDGE_ONE) {
          check(
            (asset
              ? line === LINE_CN
              : cname === true &&
                (host === APEX
                  ? line !== LINE_DEFAULT
                  : line === LINE_DEFAULT)) &&
              (cname === null ||
                cname === true ||
                (typeof cname === 'string' &&
                  DOMAIN.test(cname) &&
                  cname !== asset_host)),
            'Invalid EdgeOne binding'
          )
          fileCheck(path, 'cloud/tencent/')
          line_li.push([
            asset_host ?? (host === APEX ? domain : '*.' + domain),
            line,
            kind,
            cname,
            path
          ])
          continue
        }
        if (kind === EDGE_ESA) {
          check(!asset, 'Unsupported asset edge')
          check(
            /^cloud\/aliyun\/[\w-]+\/_\.js$/.test(path),
            'Invalid ESA reference'
          )
          esa_set.add(path)
        } else {
          check(
            kind === EDGE_CF_SAAS &&
              (host === APEX || (asset && line === LINE_DEFAULT)),
            'Unsupported edge'
          )
          fileCheck(path, 'cdn/cloudflare/zone/')
          check(
            DOMAIN.test(basename(path).slice(0, -3)),
            'Invalid Cloudflare zone'
          )
          cf_set.add(path)
        }
        line_li.push([
          asset_host ?? (host === APEX ? domain : '*.' + domain),
          line,
          kind,
          undefined,
          path
        ])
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
    const flat_line = new Set()
    for (const [line, target, subnet] of flat) {
      const route = line_li.find(
        ([name, key]) => name === domain && key === line
      )
      check(route && !flat_line.has(line), 'Invalid flatten line')
      flat_line.add(line)
      check(DOMAIN.test(target) && target !== domain, 'Invalid flatten target')
      check(
        line === LINE_DEFAULT
          ? subnet === ''
          : /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}0\/24$/.test(subnet),
        'Invalid flatten subnet'
      )
    }
    return [
      asset_host ?? domain,
      dns,
      [...esa_set][0],
      [...cf_set][0],
      line_li,
      source,
      legacy,
      flat,
      domain
    ]
  }

export const SITE_HOST = 0,
  SITE_DNS = 1,
  SITE_ESA = 2,
  SITE_CF = 3,
  SITE_LINE_LI = 4,
  SITE_SOURCE = 5,
  SITE_LEGACY = 6,
  SITE_FLAT = 7,
  SITE_ZONE = 8

export default async () => {
  const file_li = siteFiles(ROOT + '/site'),
    loaded_li = await Promise.all(
      file_li.map(async (file) => {
        const domain = file.slice(0, -3),
          {
            default: config,
            SYNC_ALIYUN_CDN: legacy,
            FLATTEN: flat
          } = await configLoad('site/' + file)
        return [domain, siteConfig(domain, config, legacy, flat)]
      })
    ),
    sites = [],
    hosts = new Set(),
    names = new Set()
  for (const [domain, site] of loaded_li) {
    const host = site[SITE_HOST],
      esa = site[SITE_ESA]
    check(!hosts.has(host), 'Duplicate site hostname')
    hosts.add(host)
    if (esa) {
      const key = esa + '/' + routineName(domain)
      check(!names.has(key), 'Conflicting ESA routine names')
      names.add(key)
    }
    sites.push(site)
  }
  return sites
}
