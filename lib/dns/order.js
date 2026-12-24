// Keep the same survivor even if the API reverses the result order.
export default (row_li, key) => {
  const seen = new Set()
  for (const row of row_li) {
    const id = row[key]
    if (
      !id ||
      (typeof id === 'number' && !Number.isSafeInteger(id)) ||
      seen.has(String(id))
    )
      throw new Error('Missing or ambiguous record ID')
    seen.add(String(id))
  }
  return row_li.sort((a, b) => String(a[key]).localeCompare(String(b[key])))
}
