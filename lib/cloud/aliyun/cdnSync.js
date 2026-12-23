import { certFingerprint } from 'lib/acme/x509.js'
import domainMatch from 'lib/dns/domainMatch.js'
import aliCdnHttpsLi, { CDN_HOST, CDN_VER } from './cdnHttpsLi.js'

const DOM_PAGE_SIZE = 500,
  aliCdnDomains = async function* (callFn) {
    for (let page = 1; ; ++page) {
      const data = await callFn(CDN_HOST, 'DescribeUserDomains', CDN_VER, [
          ['PageNumber', page],
          ['PageSize', DOM_PAGE_SIZE]
        ]),
        page_li = data?.Domains?.PageData ?? [],
        out_li = []
      page_li.forEach(({ DomainName, DomainStatus }) => {
        if (DomainName) out_li.push([DomainName, DomainStatus ?? ''])
      })
      if (out_li.length) yield out_li
      if (page_li.length < DOM_PAGE_SIZE) return
    }
  },
  aliCdnCertFp = (callFn, cert_name, fp_cache) => {
    let pending = fp_cache.get(cert_name)
    if (!pending) {
      pending = (async () => {
        const data = await callFn(
            CDN_HOST,
            'DescribeCdnCertificateDetail',
            CDN_VER,
            [['CertName', cert_name]]
          ),
          pem = data?.Cert ?? ''
        return pem ? await certFingerprint(pem) : ''
      })()
      fp_cache.set(cert_name, pending)
    }
    return pending
  }

export default async (
  callFn,
  root_domain,
  crt,
  key,
  managed_domain_li = [root_domain]
) => {
  const target_fp = await certFingerprint(crt),
    status_map = new Map()
  for await (const page of aliCdnHttpsLi(callFn)) {
    for (const [name, status, cert_name] of page) {
      if (status === 'expired' || domainMatch(root_domain, name))
        status_map.set(name, [status, cert_name])
    }
  }
  let bound = 0,
    unbound = 0,
    skipped = 0
  for await (const page of aliCdnDomains(callFn)) {
    const fp_cache = new Map()
    for (const [cdn_domain, dom_status] of page) {
      if (dom_status !== 'online') continue
      const [cert_status = '', cert_name = ''] =
        status_map.get(cdn_domain) ?? []
      if (domainMatch(root_domain, cdn_domain)) {
        const cur_fp =
          cert_status === 'ok' && cert_name
            ? await aliCdnCertFp(callFn, cert_name, fp_cache)
            : ''
        if (cur_fp === target_fp) {
          ++skipped
          continue
        }
        await callFn(CDN_HOST, 'SetCdnDomainSSLCertificate', CDN_VER, [
          ['DomainName', cdn_domain],
          ['SSLProtocol', 'on'],
          ['CertType', 'upload'],
          ['CertName', cdn_domain + '-' + Date.now()],
          ['SSLPub', crt],
          ['SSLPri', key]
        ])
        ++bound
        console.log('aliyun cdn bind ' + cdn_domain + ' <- ' + root_domain)
        continue
      }
      if (
        cert_status === 'expired' &&
        !managed_domain_li.some((dom) => domainMatch(dom, cdn_domain))
      ) {
        await callFn(CDN_HOST, 'SetCdnDomainSSLCertificate', CDN_VER, [
          ['DomainName', cdn_domain],
          ['SSLProtocol', 'off']
        ])
        ++unbound
        console.log('aliyun cdn unbind expired ' + cdn_domain)
      }
    }
  }
  return [bound, unbound, skipped]
}
