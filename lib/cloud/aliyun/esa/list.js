import pages, { expires } from 'lib/cdn/pages.js'
import domainClean from 'lib/dns/domainClean.js'

// ESA does not report binding state here. Unknown must never mean unbound.
export default async function* list(
  call,
  site_id,
  managed_ids,
  reverse = false
) {
  const read = async (page, size) => {
    const { Result = [], TotalCount } = await call(
      'ListCertificates',
      [
        ['SiteId', site_id],
        ['PageNumber', page],
        ['PageSize', size],
        ['ValidOnly', false]
      ],
      'POST'
    )
    return [Result, TotalCount]
  }
  for await (const rows of pages(read, 20, reverse)) {
    yield rows.map((row) => normalize(row, managed_ids))
  }
}

export const normalize = (
  {
    Id,
    FingerprintSha256,
    NotBefore,
    NotAfter,
    Status,
    Type,
    Name,
    CommonName,
    SAN
  },
  managed_ids
) => {
  const names = [CommonName, ...(SAN ?? '').split(',')]
    .map(domainClean)
    .filter(Boolean)
  return [
    Id,
    FingerprintSha256?.replaceAll(':', '').toLowerCase() ?? null,
    expires(NotAfter, 'Z'),
    null,
    Type === 'upload' && managed_ids?.has(Id) === true,
    ['OK', 'Expiring', 'Issued'].includes(Status) ? names : [],
    Type === 'upload' ? Name : null,
    Status === 'Expired',
    names,
    expires(NotBefore, 'Z')
  ]
}
