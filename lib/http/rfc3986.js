const SUB_CHAR_RE = /[!'()*]/g

export default (val) =>
  encodeURIComponent(String(val)).replace(
    SUB_CHAR_RE,
    (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase()
  )
