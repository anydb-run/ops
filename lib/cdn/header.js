// Normalize before filtering so case variants cannot bypass platform limits.
const keep =
  /^(?:access-control-|content-(?:type|encoding|length|range)$|cache-control$|etag$|last-modified$|vary$|location$|set-cookie$|alt-svc$)/

export default (...group_li) => {
  const seen = new Set()
  for (const name of group_li.flat()) {
    const key = name.toLowerCase()
    if (!/^[a-z0-9_-]+$/.test(key) || keep.test(key))
      throw Error('Invalid or protected response header: ' + key)
    seen.add(key)
  }
  return [...seen]
}
