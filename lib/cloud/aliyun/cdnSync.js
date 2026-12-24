import { certFingerprint } from 'lib/acme/x509.js'
import domainMatch from 'lib/dns/domainMatch.js'
import pages from 'lib/cdn/page_li.js'
import httpsPages, { CDN_HOST, CDN_VER } from './cdnHttpsLi.js'

// Share a snapshot only among jobs claimed together. Retain managed hosts only.
export const inventory = async (call, domains) => {
  const hosts = new Map(),
    managed = (host) => domains.some((domain) => domainMatch(domain, host)),
    read = async (page, size) => {
      const { Domains, TotalCount } = await call(
        CDN_HOST,
        'DescribeUserDomains',
        CDN_VER,
        [
          ['PageNumber', page],
          ['PageSize', size]
        ]
      )
      return [Domains?.PageData ?? [], TotalCount]
    }
  for await (const rows of pages(read, 500))
    for (const { DomainName, DomainStatus } of rows)
      if (DomainStatus === 'online' && managed(DomainName))
        hosts.set(DomainName, null)
  if (hosts.size)
    for await (const rows of httpsPages(call))
      for (const [host, status, name] of rows)
        if (hosts.has(host) && ['ok', 'expire_soon'].includes(status))
          hosts.set(host, name)
  return [hosts, new Map()]
}

const current = async (call, name) => {
  const { Cert } = await call(
    CDN_HOST,
    'DescribeCdnCertificateDetail',
    CDN_VER,
    [['CertName', name]]
  )
  if (!Cert) throw Error('Missing CDN certificate')
  return certFingerprint(Cert)
}

export default async (
  call,
  domain,
  crt,
  key,
  snapshot = inventory(call, [domain])
) => {
  const [hosts, fingerprints] = await snapshot,
    target = await certFingerprint(crt)
  let bound = 0,
    skipped = 0
  for (const [host, name] of hosts) {
    if (!domainMatch(domain, host)) continue
    if (name) {
      if (!fingerprints.has(name)) fingerprints.set(name, current(call, name))
      if ((await fingerprints.get(name)) === target) {
        ++skipped
        continue
      }
    }
    await call(CDN_HOST, 'SetCdnDomainSSLCertificate', CDN_VER, [
      ['DomainName', host],
      ['SSLProtocol', 'on'],
      ['CertType', 'upload'],
      ['CertName', 'ops-' + host + '-' + Date.now()],
      ['SSLPub', crt],
      ['SSLPri', key]
    ])
    ++bound
  }
  return [bound, 0, skipped]
}
