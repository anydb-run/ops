const HTTPS_PAGE_SIZE = 100

export const CDN_HOST = 'cdn.aliyuncs.com',
  CDN_VER = '2018-05-10'

export default async (callFn) => {
  const out_li = []
  for (let page = 1; ; ++page) {
    let data
    try {
      data = await callFn(CDN_HOST, 'DescribeCdnHttpsDomainList', CDN_VER, [
        ['PageNumber', page],
        ['PageSize', HTTPS_PAGE_SIZE]
      ])
    } catch (err) {
      if (err?.code === 'NoHttpsDomain') return out_li
      throw err
    }
    const info_li = data?.CertInfos?.CertInfo ?? []
    info_li.forEach(({ DomainName, CertStatus, CertName }) => {
      if (DomainName)
        out_li.push([DomainName, CertStatus ?? '', CertName ?? ''])
    })
    if (info_li.length < HTTPS_PAGE_SIZE) break
  }
  return out_li
}
