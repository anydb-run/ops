import aliCdnHttpsLi from './cdnHttpsLi.js'

const CAS_HOST = 'cas.aliyuncs.com',
  CAS_VER = '2020-04-07',
  CAS_PAGE_SIZE = 50,
  endTimeMs = (val) => {
    if (val === undefined || val === null || val === '') return 0
    const num = Number(val)
    if (Number.isFinite(num)) return num
    const parsed = Date.parse(String(val))
    return Number.isFinite(parsed) ? parsed : 0
  },
  isBoundErr = (err) => {
    const code = String(err?.code ?? '').toLowerCase(),
      msg = String(err?.message ?? '').toLowerCase()
    return (
      code.includes('inuse') ||
      code.includes('bound') ||
      code.includes('using') ||
      msg.includes('in use') ||
      msg.includes('bound') ||
      msg.includes('using')
    )
  },
  boundCertIdSet = async (callFn) => {
    const id_set = new Set()
    try {
      for (let page = 1; ; ++page) {
        const data = await callFn(CAS_HOST, 'ListCloudResources', CAS_VER, [
            ['CurrentPage', page],
            ['ShowSize', CAS_PAGE_SIZE]
          ]),
          row_li = data?.Data ?? []
        row_li.forEach(({ CertId }) => {
          if (CertId !== undefined && CertId !== null) {
            id_set.add(Number(CertId))
          }
        })
        if (row_li.length < CAS_PAGE_SIZE) break
      }
    } catch (err) {
      console.error('aliyun cas ListCloudResources skipped: ' + err.message)
    }
    return id_set
  }

export default async (callFn, now_ms = Date.now()) => {
  const [https_li, bound_id_set] = await Promise.all([
      aliCdnHttpsLi(callFn),
      boundCertIdSet(callFn)
    ]),
    bound_name_set = new Set()
  https_li.forEach(([, , cert_name]) => {
    if (cert_name) bound_name_set.add(cert_name)
  })
  let deleted = 0,
    skipped = 0
  for (let page = 1; ; ++page) {
    const data = await callFn(CAS_HOST, 'ListUserCertificateOrder', CAS_VER, [
        ['OrderType', 'UPLOAD'],
        ['Status', 'EXPIRED'],
        ['CurrentPage', page],
        ['ShowSize', CAS_PAGE_SIZE]
      ]),
      order_li = data?.CertificateOrderList ?? []
    for (const { CertificateId, Name, CertEndTime } of order_li) {
      const cert_id = Number(CertificateId),
        end_ms = endTimeMs(CertEndTime)
      if (
        !CertificateId ||
        (end_ms && end_ms > now_ms) ||
        bound_id_set.has(cert_id) ||
        (Name && bound_name_set.has(Name))
      ) {
        ++skipped
        continue
      }
      try {
        await callFn(CAS_HOST, 'DeleteUserCertificate', CAS_VER, [
          ['CertId', cert_id]
        ])
        ++deleted
        console.log('aliyun cas delete expired cert=' + cert_id)
      } catch (err) {
        if (isBoundErr(err)) {
          ++skipped
          console.log('aliyun cas skip bound cert=' + cert_id)
          continue
        }
        throw err
      }
    }
    if (order_li.length < CAS_PAGE_SIZE) break
  }
  return [deleted, skipped]
}
