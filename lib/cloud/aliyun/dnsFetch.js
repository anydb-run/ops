import { acs3Call } from './sign.js'

const DNS_HOST = 'alidns.aliyuncs.com',
  DNS_VER = '2015-01-09',
  PAGE_SIZE = 100,
  defaultCall = (ak, sk, action, param_li) =>
    acs3Call(ak, sk, DNS_HOST, action, DNS_VER, param_li),
  isAcmeType = (type) => type === 'TXT' || type === 'CNAME',
  aliDnsRecordLi = async (ak, sk, domain, rr, callFn = defaultCall) => {
    const out_li = []
    for (let page = 1; ; ++page) {
      const data = await callFn(ak, sk, 'DescribeDomainRecords', [
          ['DomainName', domain],
          ['RRKeyWord', rr],
          ['PageNumber', page],
          ['PageSize', PAGE_SIZE]
        ]),
        rec_li = data?.DomainRecords?.Record ?? []
      rec_li.forEach(({ RecordId, RR, Type, Value }) => {
        if (RR === rr && isAcmeType(Type)) {
          out_li.push([RecordId, Type, Value])
        }
      })
      if (rec_li.length < PAGE_SIZE) break
    }
    return out_li
  },
  aliDnsRecordRm = async (ak, sk, record_id, callFn = defaultCall) => {
    await callFn(ak, sk, 'DeleteDomainRecord', [['RecordId', record_id]])
  },
  aliDnsRecordAdd = async (
    ak,
    sk,
    domain,
    rr,
    type,
    val,
    callFn = defaultCall
  ) => {
    try {
      await callFn(ak, sk, 'AddDomainRecord', [
        ['DomainName', domain],
        ['RR', rr],
        ['Type', type],
        ['Value', val],
        ['TTL', 600]
      ])
    } catch (err) {
      if (err?.code === 'DomainRecordDuplicate') return
      throw err
    }
  }

export const aliyunDnsChallenge = (ak, sk, callFn = defaultCall) => {
  const challengeClean = async (domain, rr) => {
      const rec_li = await aliDnsRecordLi(ak, sk, domain, rr, callFn)
      await Promise.all(
        rec_li.map(([record_id]) => aliDnsRecordRm(ak, sk, record_id, callFn))
      )
    },
    txtSet = async (domain, rr, val_li) => {
      await challengeClean(domain, rr)
      for (const val of val_li) {
        await aliDnsRecordAdd(ak, sk, domain, rr, 'TXT', val, callFn)
      }
    }
  return [txtSet, challengeClean]
}
