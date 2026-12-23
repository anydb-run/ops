import pages from 'lib/cdn/pages.js'
import httpsPages from '../cdnHttpsLi.js'

export const CAS_HOST = 'cas.aliyuncs.com',
  CAS_VER = '2020-04-07'

const SIZE = 50,
  bindingIds = async (call) => {
    const ids = new Set()
    for (let page = 1; ; ++page) {
      const { Data, TotalCount } = await call(
        CAS_HOST,
        'ListCloudResources',
        CAS_VER,
        [
          ['CurrentPage', page],
          ['ShowSize', SIZE]
        ]
      )
      if (
        !Array.isArray(Data) ||
        (Data.length < SIZE && TotalCount > (page - 1) * SIZE + Data.length)
      )
        throw Error('Incomplete CAS binding list')
      for (const row of Data)
        if (row.CertId != null) ids.add(String(row.CertId))
      if (Data.length < SIZE || TotalCount === page * SIZE) return ids
    }
  },
  bindingNames = async (call) => {
    const names = new Set()
    for await (const page of httpsPages(call))
      for (const [, , name] of page) if (name) names.add(name)
    return names
  }

// Limit the inventory to uploaded, expired orders. Keep only binding keys between pages.
export default async function* list(
  call,
  _scope,
  managed_ids,
  reverse = false
) {
  const read = async (page, limit) => {
    const { CertificateOrderList: rows, TotalCount } = await call(
      CAS_HOST,
      'ListUserCertificateOrder',
      CAS_VER,
      [
        ['OrderType', 'UPLOAD'],
        ['Status', 'EXPIRED'],
        ['CurrentPage', page],
        ['ShowSize', limit]
      ]
    )
    if (!Array.isArray(rows)) throw Error('Missing CAS certificate list')
    return [
      rows,
      TotalCount ?? (page === 1 && rows.length < limit ? rows.length : null)
    ]
  }
  let names, ids
  for await (const rows of pages(read, SIZE, reverse)) {
    if (!ids)
      [names, ids] = await Promise.all([bindingNames(call), bindingIds(call)])
    yield rows.map(({ CertificateId: id, Name: name, CertEndTime: end }) => [
      id,
      null,
      Number(end) > 0 ? Number(end) : null,
      ids.has(String(id)) || names.has(name),
      managed_ids?.has(id) === true,
      [],
      name
    ])
  }
}
