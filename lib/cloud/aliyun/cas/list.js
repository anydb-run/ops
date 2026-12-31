import pages from 'lib/cdn/page_li.js'
import httpsPages from '../cdnHttpsLi.js'

export const CAS_HOST = 'cas.aliyuncs.com',
  CAS_VER = '2020-04-07'
const SIZE = 50,
  inventory = (call, action, field, total, params = []) =>
    pages(
      async (page, size) => {
        const data = await call(CAS_HOST, action, CAS_VER, [
          ...params,
          ['CurrentPage', page],
          ['ShowSize', size]
        ])
        if (
          (data.CurrentPage != null && data.CurrentPage !== page) ||
          (data.ShowSize != null && data.ShowSize !== size)
        )
          throw Error('Unexpected CAS pagination')
        return [data[field] ?? [], data[total]]
      },
      SIZE,
      action === 'ListUserCertificateOrder'
    ),
  bindings = async (call) => {
    const ids = new Set(),
      names = new Set()
    for await (const rows of inventory(
      call,
      'ListCloudResources',
      'Data',
      'Total'
    ))
      for (const { CertId, CertName } of rows) {
        if (CertId != null) ids.add(String(CertId))
        if (CertName) names.add(CertName)
      }
    for await (const rows of httpsPages(call))
      for (const [, , name] of rows) if (name) names.add(name)
    return [ids, names]
  }

// UPLOAD returns Expired and EndDate, not the purchase order's CertEndTime.
export default async function* list(call) {
  let ids, names
  for await (const rows of inventory(
    call,
    'ListUserCertificateOrder',
    'CertificateOrderList',
    'TotalCount',
    [
      ['OrderType', 'UPLOAD'],
      ['Status', 'EXPIRED']
    ]
  )) {
    if (!ids) [ids, names] = await bindings(call)
    yield rows.filter(
      ({ CertificateId: id, Name, Upload, Expired }) =>
        Number.isSafeInteger(id) &&
        id > 0 &&
        Upload === true &&
        Expired === true &&
        !ids.has(String(id)) &&
        !names.has(Name)
    )
  }
}
