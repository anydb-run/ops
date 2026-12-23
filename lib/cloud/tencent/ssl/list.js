import pages, { expires } from 'lib/cdn/pages.js'
import domainClean from 'lib/dns/domainClean.js'

// The SSL inventory is distinct from EdgeOne's acceleration domains.
export default async function* list(
  client,
  project_id,
  managed_ids,
  reverse = false,
  filter
) {
  const read = async (page, size) => {
    const { Certificates = [], TotalCount } = await client.DescribeCertificates(
      {
        ProjectId: project_id,
        ...filter,
        Offset: (page - 1) * size,
        Limit: size,
        CertificateType: 'SVR'
      }
    )
    return [Certificates, TotalCount]
  }
  for await (const rows of pages(read, 20, reverse)) {
    yield rows.map(
      ({
        CertificateId,
        CertEndTime,
        BoundResource,
        Status,
        Domain,
        CertSANs,
        SubjectAltName,
        Alias,
        From
      }) => [
        CertificateId,
        null,
        expires(CertEndTime, '+08:00'),
        Array.isArray(BoundResource) ? BoundResource.length > 0 : null,
        managed_ids?.has(CertificateId) === true,
        Status === 1
          ? [Domain, ...(CertSANs ?? SubjectAltName ?? [])]
              .map(domainClean)
              .filter(Boolean)
          : [],
        Alias ?? null,
        Status === 3,
        Array.isArray(CertSANs ?? SubjectAltName)
          ? [Domain, ...(CertSANs ?? SubjectAltName)].map(domainClean)
          : [],
        From
      ]
    )
  }
}
