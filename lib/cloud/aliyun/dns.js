import { DescribeDomainRecordsRequest } from '@alicloud/alidns20150109'

const PAGE_SIZE = 500,
  aliyunRecordLi = async (dns_client, domain) => {
    const out_li = []
    let page_num = 1
    while (true) {
      let res
      try {
        res = await dns_client.describeDomainRecords(
          new DescribeDomainRecordsRequest({
            domainName: domain,
            pageNumber: page_num,
            pageSize: PAGE_SIZE
          })
        )
      } catch (err) {
        if (err?.code === 'InvalidDomainName.NoExist') return []
        throw err
      }
      const body = res?.body,
        record_li = body?.domainRecords?.record ?? [],
        total = Number(body?.totalCount ?? 0)
      record_li.forEach((item) => {
        const { RR: rr, type, value, TTL: ttl, priority, line, status } = item
        out_li.push([rr, type, value, ttl, priority, line, status])
      })
      if (out_li.length >= total || record_li.length < PAGE_SIZE) break
      ++page_num
    }
    return out_li
  }

export default aliyunRecordLi
