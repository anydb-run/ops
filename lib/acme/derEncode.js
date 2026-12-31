import utf8 from 'lib/crypto/utf8.js'

const derConcat = (part_li) => {
    let total = 0
    part_li.forEach((part) => {
      total += part.length
    })
    const out = new Uint8Array(total)
    let off = 0
    part_li.forEach((part) => {
      out.set(part, off)
      off += part.length
    })
    return out
  },
  derLen = (len) => {
    if (len < 0x80) return Uint8Array.of(len)
    const byte_li = []
    let n = len
    while (n > 0) {
      byte_li.unshift(n & 0xff)
      n >>>= 8
    }
    return Uint8Array.of(0x80 | byte_li.length, ...byte_li)
  }

export const derTag = (tag, body) =>
    derConcat([Uint8Array.of(tag), derLen(body.length), body]),
  derSeq = (part_li) => derTag(0x30, derConcat(part_li)),
  derSet = (part_li) => derTag(0x31, derConcat(part_li)),
  derInt = (raw_bytes) => {
    let start = 0
    while (start < raw_bytes.length - 1 && raw_bytes[start] === 0) {
      ++start
    }
    const body = raw_bytes.subarray(start),
      padded = body[0] >= 0x80 ? derConcat([Uint8Array.of(0), body]) : body
    return derTag(0x02, padded)
  },
  derBitStr = (bytes) => derTag(0x03, derConcat([Uint8Array.of(0), bytes])),
  derOctet = (bytes) => derTag(0x04, bytes),
  derUtf8 = (str) => derTag(0x0c, utf8(str)),
  derOid = (oid_bytes) => derTag(0x06, Uint8Array.from(oid_bytes))
