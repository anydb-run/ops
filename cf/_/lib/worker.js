import cfReq from 'lib/cloud/cloudflare/api.js'
import { DEFAULT_HD_BINDING } from '../db/pg/binding.js'

const LEAD_DOT_RE = /^\.\//,
  LEAD_CF_RE = /^cf\//,
  EDGE_SLASH_RE = /^\/+|\/+$/g,
  NON_NAME_RE = /[^a-z0-9-]/g,
  PROTO_RE = /^https?:\/\//i,
  TRAIL_WILD_RE = /\/?\*+$/,
  DEFAULT_MAIN = 'src/index.js',
  DEFAULT_COMPAT_DATE = '2026-12-21',
  DEFAULT_COMPAT_FLAGS = ['nodejs_compat'],
  routeUrlFromEntry = (entry) => {
    const raw = typeof entry === 'string' ? entry : entry.pattern
    if (!raw) return ''
    const clean = raw
      .trim()
      .replace(PROTO_RE, '')
      .replace(TRAIL_WILD_RE, '')
      .replace(EDGE_SLASH_RE, '')
    return clean ? 'https://' + clean : ''
  },
  hdNorm = (item, worker_name) => {
    const conf_obj = typeof item === 'string' ? { conf: item } : item,
      binding = conf_obj.binding ?? DEFAULT_HD_BINDING,
      name =
        conf_obj.name ??
        (binding === DEFAULT_HD_BINDING
          ? worker_name + '-pg'
          : worker_name + '-' + binding.toLowerCase())
    return { ...conf_obj, binding, name }
  }

export const workerPathClean = (raw_path) => {
    const rel = raw_path
      .trim()
      .replaceAll('\\', '/')
      .replace(LEAD_DOT_RE, '')
      .replace(LEAD_CF_RE, '')
      .replace(EDGE_SLASH_RE, '')
    if (!rel) throw new Error('Worker path must not be empty')
    const seg_li = rel.split('/')
    if (seg_li.some((seg) => !seg || seg === '.' || seg === '..')) {
      throw new Error('Invalid worker path: ' + raw_path)
    }
    if (seg_li[0] === '_' || seg_li[0] === 'node_modules') {
      throw new Error(
        'Worker path cannot target _ or node_modules: ' + raw_path
      )
    }
    return seg_li.join('/')
  },
  workerNameFromPath = (rel_path) =>
    workerPathClean(rel_path)
      .toLowerCase()
      .replaceAll('/', '-')
      .replace(NON_NAME_RE, '-'),
  workerUrlLi = (cfg, subdomain = '') => {
    const raw_li = []
    if (Array.isArray(cfg.routes)) raw_li.push(...cfg.routes)
    if (cfg.route) raw_li.push(cfg.route)
    const custom_li = Array.from(
      new Set(raw_li.map(routeUrlFromEntry).filter(Boolean))
    )
    if (custom_li.length > 0) return custom_li
    const clean_sub = subdomain.trim()
    if (clean_sub && cfg.name) {
      return ['https://' + cfg.name + '.' + clean_sub + '.workers.dev']
    }
    return []
  },
  cfWorkersSubdomain = async (token, account_id) => {
    const res = await cfReq(
      token,
      '/accounts/' + account_id + '/workers/subdomain'
    )
    return res.subdomain ?? ''
  },
  cfWorkerRm = async (token, account_id, script_name) => {
    try {
      await cfReq(
        token,
        '/accounts/' +
          account_id +
          '/workers/scripts/' +
          encodeURIComponent(script_name),
        'DELETE'
      )
      return true
    } catch (err) {
      if (err?.status === 404) return false
      throw err
    }
  },
  wranglerConfigResolve = async (rel_path, cfg, hyperdriveResolve) => {
    const { cron, hyperdrive, ...rest } = cfg,
      name = rest.name ?? workerNameFromPath(rel_path),
      resolved = {
        name,
        main: DEFAULT_MAIN,
        compatibility_date: DEFAULT_COMPAT_DATE,
        compatibility_flags: [...DEFAULT_COMPAT_FLAGS],
        ...rest
      }
    if (cron) {
      const cron_li = Array.isArray(cron) ? cron : [cron]
      resolved.triggers = { ...rest.triggers, crons: cron_li }
    }
    if (hyperdrive) {
      const raw_li = Array.isArray(hyperdrive) ? hyperdrive : [hyperdrive],
        hd_li = []
      for (const raw_item of raw_li) {
        const item = hdNorm(raw_item, name)
        if (item.conf) {
          const id = await hyperdriveResolve(
            item.binding,
            item.name,
            item.conf,
            item.caching
          )
          hd_li.push({ binding: item.binding, id })
        } else {
          hd_li.push({ binding: item.binding, id: item.id })
        }
      }
      resolved.hyperdrive = hd_li
    }
    return resolved
  }
