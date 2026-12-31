import { createHash } from 'node:crypto'
import { memoryInventory } from './index.js'

export default ([asset_map, page_map, lang_li]) => {
  if (!page_map.has('index.html') || !asset_map.size)
    throw Error('Incomplete build')
  if (!Array.isArray(lang_li)) throw Error('Missing language list')
  for (const lang of lang_li)
    if (!page_map.has(lang)) throw Error('Missing language entry ' + lang)
  const asset_li = memoryInventory(asset_map),
    page_li = memoryInventory(page_map),
    hash = createHash('sha3-256')
      .update(JSON.stringify([asset_li, page_li]))
      .digest('hex')
  return [asset_li, page_li, hash]
}
