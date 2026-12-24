const SUB_CHAR_RE = /[!'()*]/g,
  escape = (val) =>
    encodeURIComponent(String(val)).replace(
      SUB_CHAR_RE,
      (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase()
    )

export const pathEncode = (path) => path.split('/').map(escape).join('/')

export default escape
