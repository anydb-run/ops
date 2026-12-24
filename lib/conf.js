const LEAD_PREFIX_RE = /^\.\//,
  LEAD_CONF_RE = /^conf\//,
  valRead = (mod, rel, key, required) => {
    const val = mod[key]
    if (required && !val) {
      throw new Error('Missing required config export: ' + rel + ':' + key)
    }
    return val
  }

export const CONF_REL_PATH = 0,
  CONF_VAL_LI = 1,
  configLoad = (file) => import(import.meta.dirname + '/../conf/' + file),
  confRelPath = (provider, raw_name) => {
    let rel = String(raw_name).trim().replace(LEAD_PREFIX_RE, '')
    rel = rel.replace(LEAD_CONF_RE, '')
    const prefix = provider + '/'
    if (rel.startsWith(prefix)) rel = rel.slice(prefix.length)
    if (provider === 'cloud/aliyun' && /^[^/]+\/?$/.test(rel))
      rel = rel.replace(/\/$/, '') + '/_'
    return prefix + (rel.endsWith('.js') ? rel : rel + '.js')
  },
  confLoad = async (provider, raw_name, req_key_li, opt_key_li = []) => {
    const rel = confRelPath(provider, raw_name),
      mod = await configLoad(rel),
      val_li = [
        ...req_key_li.map((key) => valRead(mod, rel, key, true)),
        ...opt_key_li.map((key) => valRead(mod, rel, key, false))
      ]
    return [rel, val_li]
  },
  confDefaultLoad = async (provider, raw_name) => {
    const rel = confRelPath(provider, raw_name),
      mod = await configLoad(rel)
    if (mod.default === undefined) {
      throw new Error('Missing required default export: ' + rel)
    }
    return [rel, mod.default]
  }
