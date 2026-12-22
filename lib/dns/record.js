import domainClean from './domainClean.js'
import txtFormat from './txtFormat.js'

export { domainClean, txtFormat }

const DEFAULT_TTL = 300,
  TRAIL_DOT_RE = /\.+$/,
  SPACE_RE = /\s+/,
  RAW_RR = 0,
  RAW_TYPE = 1,
  RAW_VALUE = 2,
  RAW_TTL = 3,
  RAW_PRIORITY = 4,
  RAW_LINE = 5,
  RAW_STATUS = 6,
  isSupportedType = (type) =>
    type === 'A' ||
    type === 'AAAA' ||
    type === 'CNAME' ||
    type === 'MX' ||
    type === 'TXT' ||
    type === 'NS' ||
    type === 'SRV' ||
    type === 'CAA',
  ttlClamp = (raw_ttl) => {
    const num = Number(raw_ttl)
    if (!Number.isFinite(num) || num < 1) return DEFAULT_TTL
    return Math.trunc(num)
  },
  fqdnJoin = (clean_rr, clean_domain) => {
    if (!clean_rr || clean_rr === '@') return clean_domain + '.'
    return clean_rr + '.' + clean_domain + '.'
  },
  mxFormat = (trimmed, priority) => {
    if (priority != null && priority !== '') {
      return String(priority) + ' ' + dotEnsure(trimmed)
    }
    const part_li = trimmed.split(SPACE_RE).filter(Boolean)
    if (part_li.length >= 2) {
      return part_li[0] + ' ' + dotEnsure(part_li[1])
    }
    return dotEnsure(trimmed)
  },
  srvFormat = (trimmed, priority) => {
    const part_li = trimmed.split(SPACE_RE).filter(Boolean)
    if (part_li.length === 3 && priority != null && priority !== '') {
      part_li.unshift(String(priority))
    }
    if (part_li.length > 0) {
      const last = part_li.length - 1
      part_li[last] = dotEnsure(part_li[last])
    }
    return part_li.join(' ')
  },
  rawSkipReason = (rr, type, line, status) => {
    if (status !== 'ENABLE') return SKIP_DISABLED
    if ((!rr || rr === '@') && (type === 'NS' || type === 'SOA')) {
      return SKIP_APEX_NS_SOA
    }
    if (!isSupportedType(type)) return SKIP_UNSUPPORTED_TYPE
    if (line && line !== 'default') return SKIP_NON_DEFAULT_LINE
    return 0
  }

export const REC_NAME = 0,
  REC_TYPE = 1,
  REC_TTL = 2,
  REC_VALUE_LI = 3,
  GROUP_REC_LI = 0,
  GROUP_SKIP_LI = 1,
  SKIP_RR = 0,
  SKIP_TYPE = 1,
  SKIP_VALUE = 2,
  SKIP_REASON = 3,
  SKIP_DISABLED = 1,
  SKIP_APEX_NS_SOA = 2,
  SKIP_UNSUPPORTED_TYPE = 3,
  SKIP_NON_DEFAULT_LINE = 4,
  dotTrim = (str) =>
    String(str ?? '')
      .trim()
      .replace(TRAIL_DOT_RE, ''),
  nsLiClean = (ns_li) => ns_li.map(dotTrim).filter(Boolean),
  recKey = (fqdn, type) =>
    String(fqdn ?? '').toLowerCase() + '\0' + String(type ?? '').toUpperCase(),
  strLiSame = (a_li, b_li) => {
    const left_li = [...a_li].sort(),
      right_li = [...b_li].sort()
    if (left_li.length !== right_li.length) return false
    return left_li.every((item, idx) => item === right_li[idx])
  },
  dotEnsure = (host) => {
    const trimmed = String(host).trim()
    if (trimmed === '.' || trimmed.endsWith('.')) return trimmed
    return trimmed + '.'
  },
  fqdnMake = (rr, domain) => fqdnJoin(String(rr).trim(), domainClean(domain)),
  nsLiSame = (a_li, b_li) =>
    strLiSame(
      nsLiClean(a_li).map((ns) => ns.toLowerCase()),
      nsLiClean(b_li).map((ns) => ns.toLowerCase())
    ),
  valueFormat = (type, value, priority) => {
    const upper = String(type).toUpperCase(),
      trimmed = String(value).trim()
    if (upper === 'CNAME' || upper === 'NS') return dotEnsure(trimmed)
    if (upper === 'MX') return mxFormat(trimmed, priority)
    if (upper === 'SRV') return srvFormat(trimmed, priority)
    if (upper === 'TXT') return txtFormat(trimmed)
    return trimmed
  },
  aliyunRecordGroup = (raw_li, domain) => {
    const clean_domain = domainClean(domain),
      group_map = new Map(),
      skip_li = []
    raw_li.forEach((row) => {
      const rr = String(row[RAW_RR] ?? '').trim(),
        type = String(row[RAW_TYPE] ?? '')
          .trim()
          .toUpperCase(),
        raw_value = row[RAW_VALUE] ?? '',
        ttl = ttlClamp(row[RAW_TTL]),
        priority = row[RAW_PRIORITY],
        line = String(row[RAW_LINE] ?? '').trim(),
        status = String(row[RAW_STATUS] ?? '').trim(),
        reason = rawSkipReason(rr, type, line, status)
      if (reason) {
        skip_li.push([rr, type, raw_value, reason])
        return
      }
      const fqdn = fqdnJoin(rr, clean_domain),
        key = recKey(fqdn, type),
        formatted = valueFormat(type, raw_value, priority),
        entry = group_map.get(key)
      if (!entry) {
        group_map.set(key, [fqdn, type, ttl, [formatted]])
        return
      }
      if (ttl < entry[REC_TTL]) entry[REC_TTL] = ttl
      if (!entry[REC_VALUE_LI].includes(formatted)) {
        entry[REC_VALUE_LI].push(formatted)
      }
    })
    return [Array.from(group_map.values()), skip_li]
  }
