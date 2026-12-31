import { EDGE_CF_SAAS, EDGE_ONE, EDGE_ESA } from 'conf/site/_.js'

export const provider = async (kind) => {
  switch (kind) {
    case EDGE_CF_SAAS:
      return import('lib/cloud/cloudflare/cdn/purge.js')
    case EDGE_ONE:
      return import('lib/cloud/tencent/edgeone/purge.js')
    case EDGE_ESA:
      return import('lib/cloud/aliyun/esa/purge.js')
    default:
      throw Error('Unknown CDN')
  }
}

const MAX_URL = 100,
  MAX_BYTES = 64 * 1024

// The first byte accounts for '['. Each item includes its separator or the final ']'.
export default function* purgeBatch(limit, host, task_li) {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_URL)
    throw Error('Invalid purge limit')
  const base = 'https://' + host
  let row_li = [],
    url_li = [],
    bytes = 1
  for (const [row, path] of task_li) {
    const url = base + path,
      size = Buffer.byteLength(JSON.stringify(url)) + 1
    if (size + 1 > MAX_BYTES) throw Error('Oversized purge URL')
    if (row_li.length === limit || bytes + size > MAX_BYTES) {
      yield [row_li, url_li]
      row_li = []
      url_li = []
      bytes = 1
    }
    row_li.push(row)
    url_li.push(url)
    bytes += size
  }
  if (row_li.length) yield [row_li, url_li]
}
