const DER_NEXT = 3

export const DER_TAG = 0,
  DER_START = 1,
  DER_END = 2,
  derRead = (buf, offset) => {
    const tag = buf[offset],
      len_byte = buf[offset + 1]
    if (len_byte < 0x80) {
      const start = offset + 2,
        end = start + len_byte
      return [tag, start, end, end]
    }
    const count = len_byte & 0x7f
    let len = 0
    for (let i = 0; i < count; ++i) {
      len = (len << 8) | buf[offset + 2 + i]
    }
    const start = offset + 2 + count,
      end = start + len
    return [tag, start, end, end]
  },
  derChildLi = (buf, start, end) => {
    const out_li = []
    let pos = start
    while (pos < end) {
      const node = derRead(buf, pos)
      out_li.push(node)
      pos = node[DER_NEXT]
    }
    return out_li
  }
