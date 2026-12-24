import pages, { expires } from 'lib/cdn/page_li.js'
import domainClean from 'lib/dns/domainClean.js'

const EXPIRED = 3

// Read expired server certificates backwards. A lookup by ID must verify status again.
export default async function* list(client, id) {
  const read = async (page, size) => {
    const { Certificates = [], TotalCount } = await client.DescribeCertificates(
      {
        ...(id ? { CertIds: [id] } : { CertificateStatus: [EXPIRED] }),
        CertificateType: 'SVR',
        Offset: (page - 1) * size,
        Limit: size
      }
    )
    if (id && TotalCount > 1) throw Error('Ambiguous SSL certificate')
    return [Certificates, TotalCount]
  }
  for await (const rows of pages(read, 20, !id)) {
    yield rows.map(
      ({
        CertificateId,
        Status,
        CertEndTime,
        BoundResource,
        Domain,
        Alias,
        CertSANs,
        SubjectAltName
      }) => {
        const domain = domainClean(Domain),
          managed =
            domain &&
            Alias === 'ops-' + domain &&
            Array.isArray(CertSANs ?? SubjectAltName) &&
            [...(CertSANs ?? []), ...(SubjectAltName ?? [])].every(
              (name) => domainClean(name) === domain
            )
        return [
          CertificateId,
          expires(CertEndTime, '+08:00'),
          Array.isArray(BoundResource) ? BoundResource.length > 0 : null,
          Status === EXPIRED && managed ? domain : null
        ]
      }
    )
  }
}
