// Read a single page at a time. Descending order keeps offsets stable on deletion.
export default async function* pages(read, size, reverse = false) {
  if (!Number.isSafeInteger(size) || size < 1) throw Error('Invalid page size')
  let [rows, total] = await read(1, size)
  if (
    !Number.isSafeInteger(total) ||
    total < 0 ||
    !Array.isArray(rows) ||
    rows.length !== Math.min(total, size)
  )
    throw Error('Incomplete certificate list')
  if (!total) return
  const last = Math.ceil(total / size)
  if (!reverse || last === 1) yield rows
  if (last === 1) return
  const step = reverse ? -1 : 1
  for (let page = reverse ? last : 2; page >= 1 && page <= last; page += step) {
    const start = (page - 1) * size,
      expected = Math.min(size, total - start)
    let count
    ;[rows, count] = await read(page, size)
    if (
      !Array.isArray(rows) ||
      rows.length !== expected ||
      !Number.isSafeInteger(count) ||
      count > total ||
      count < (reverse ? start + expected : total)
    )
      throw Error('Certificate inventory changed during pagination')
    yield rows
  }
}

// Normalize vendor wall clocks explicitly, independent of the host time zone.
export const expires = (value, offset) => {
  if (typeof value !== 'string' || !value) return null
  const match =
    /^(\d{4})-(\d{2})-(\d{2})[ T]([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?$/.exec(
      value
    )
  if (!match) return null
  const [, year, month, day] = match
  if (
    +month < 1 ||
    +month > 12 ||
    +day < 1 ||
    +day > new Date(Date.UTC(+year, +month, 0)).getUTCDate()
  )
    return null
  const iso = value.replace(' ', 'T'),
    time = Date.parse(/(?:Z|[+-]\d\d:\d\d)$/i.test(iso) ? iso : iso + offset)
  return Number.isFinite(time) ? time : null
}
