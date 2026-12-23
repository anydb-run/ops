const HTTPS_PAGE_SIZE = 100

export const CDN_HOST = 'cdn.aliyuncs.com',
  CDN_VER = '2018-05-10'

export default async function* list(callFn) {
  for (let page = 1; ; ++page) {
    let data
    try {
      data = await callFn(CDN_HOST, 'DescribeCdnHttpsDomainList', CDN_VER, [
        ['PageNumber', page],
        ['PageSize', HTTPS_PAGE_SIZE]
      ])
    } catch (err) {
      if (page === 1 && err?.code === 'NoHttpsDomain') return
      throw err
    }
    const info_li = data?.CertInfos?.CertInfo
    if (!Array.isArray(info_li)) throw Error('Incomplete CDN HTTPS list')
    const out_li = []
    info_li.forEach(({ DomainName, CertStatus, CertName }) => {
      if (DomainName)
        out_li.push([DomainName, CertStatus ?? '', CertName ?? ''])
    })
    if (out_li.length) yield out_li
    if (info_li.length < HTTPS_PAGE_SIZE) return
  }
}
