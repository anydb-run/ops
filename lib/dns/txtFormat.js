const TXT_MAX_LEN = 255,
  TXT_QUOTED_RE = /^"[^"]*"(?:\s+"[^"]*")*$/,
  TXT_SEG_RE = /"[^"]*"/g,
  txtChunkLi = (text) => {
    const seg_li = []
    for (let i = 0; i < text.length; i += TXT_MAX_LEN) {
      seg_li.push('"' + text.slice(i, i + TXT_MAX_LEN) + '"')
    }
    return seg_li.length > 0 ? seg_li : ['""']
  }

export default (raw) => {
  const trimmed = String(raw).trim()
  if (TXT_QUOTED_RE.test(trimmed)) {
    const seg_li = trimmed.match(TXT_SEG_RE) ?? []
    if (
      seg_li.length > 0 &&
      seg_li.every((seg) => seg.length - 2 <= TXT_MAX_LEN)
    ) {
      return trimmed
    }
    if (seg_li.length === 1) {
      return txtChunkLi(trimmed.slice(1, -1)).join(' ')
    }
  }
  return txtChunkLi(trimmed).join(' ')
}
