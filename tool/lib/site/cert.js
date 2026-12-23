import { basename } from 'node:path'
import { rename } from 'node:fs/promises'
import write from '@3-/write'
import load, { certSite } from './load.js'

const path = import.meta.dirname + '/../../../conf/cert/DOMAIN.js'

export const certSource = (sites) => {
  // Direct CDN hosts use managed TLS and must not become ACME zones.
  const site_li = sites.filter(certSite),
    names = new Map(),
    lines = ['// Generated from site configuration.'],
    use = (file) => {
      if (!names.has(file)) {
        const idx = names.size,
          def = 'ACCOUNT_' + idx,
          mail = 'MAIL_' + idx
        names.set(file, [def, mail])
        lines.push(
          'import ' +
            def +
            ', { ACCOUNT as ' +
            mail +
            " } from 'conf/" +
            file +
            "'"
        )
      }
      return names.get(file)
    },
    // Credentials plus the account owner; cert.user keys on the email.
    acct = (file) => {
      const [def, mail] = use(file)
      return def + ', ' + mail
    },
    flat = [],
    saas = site_li
      .filter(([, , , cf]) => cf)
      .map(([domain, , , cf]) => [domain, basename(cf, '.js')]),
    row_li = site_li.map(([domain, dns, esa, , , , legacy, routes = []]) => {
      const dns_arg = acct(dns),
        cdn_li = []
      if (routes.length) {
        const [cred] = use(dns)
        flat.push(
          '  [' +
            JSON.stringify(domain) +
            ', ' +
            cred +
            ', ' +
            JSON.stringify(routes) +
            ']'
        )
      }
      if (esa) {
        const cdn_arg = acct(esa)
        if (legacy) cdn_li.push('cdnAliyun(' + cdn_arg + ')')
        cdn_li.push('esaAliyun(' + cdn_arg + ')')
      }
      return (
        "  ['" +
        domain +
        "', dnsHuawei(" +
        dns_arg +
        '), [' +
        cdn_li.join(', ') +
        ']]'
      )
    })
  if (row_li.length)
    lines.push("import dnsHuawei from 'lib/cloud/huawei/dnsChallenge.js'")
  if (site_li.some(([, , esa]) => esa))
    lines.push("import esaAliyun from 'lib/cloud/aliyun/esa.js'")
  if (site_li.some(([, , , , , , legacy]) => legacy))
    lines.push("import cdnAliyun from 'lib/cloud/aliyun/cdn.js'")
  return (
    lines.join('\n') +
    '\n\nexport const SAAS = ' +
    JSON.stringify(saas) +
    '\n\nexport const FLAT = [\n' +
    flat.join(',\n') +
    '\n]\n' +
    '\nexport default [\n' +
    row_li.join(',\n') +
    '\n]\n'
  )
}

export default async () => {
  const content = certSource(await load()),
    current = Bun.file(path)
  if ((await current.exists()) && (await current.text()) === content) return
  const temp = path + '.' + process.pid + '.tmp'
  await write(temp, content)
  await rename(temp, path)
}
