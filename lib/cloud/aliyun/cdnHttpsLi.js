import pages from 'lib/cdn/page_li.js'

export const CDN_HOST = 'cdn.aliyuncs.com',
  CDN_VER = '2018-05-10'

export default async function* list(call) {
  const read = async (page, size) => {
    try {
      const { CertInfos, TotalCount } = await call(
        CDN_HOST,
        'DescribeCdnHttpsDomainList',
        CDN_VER,
        [
          ['PageNumber', page],
          ['PageSize', size]
        ]
      )
      return [CertInfos?.CertInfo ?? [], TotalCount]
    } catch (err) {
      if (page === 1 && err?.code === 'NoHttpsDomain') return [[], 0]
      throw err
    }
  }
  for await (const rows of pages(read, 100)) {
    yield rows.map(({ DomainName, CertStatus, CertName }) => {
      if (!DomainName || !CertName) throw Error('Incomplete CDN HTTPS binding')
      return [DomainName, CertStatus, CertName]
    })
  }
}
