import build from './build.js'

export default (entry, format, host, except_li = []) =>
  build(entry, format, {
    APEX: JSON.stringify(host),
    EXCEPT: JSON.stringify([...new Set(except_li)].sort())
  })
