import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { isIP } from 'node:net'
import { extname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  DEFAULT_MAIL_SECRET_DIR,
  MAX_SAFE_BIGINT,
  SECRET_FILE_MODE,
  U64_MAX,
  UINT_RE,
  anydbMailNtValidate,
  assertBoolean,
  assertCleanString,
  assertSafeInt,
  assertSecretDirSafe,
  createFileExclusiveAtomic,
  ensureSecretDir,
  hasControlChars,
  readRegularFileSafe,
  srsSecretGenerate,
  validateSrsSecretHex
} from './anydbMail.js'

export const DKIM_SECRET_FILE = 'dkim_master_key.hex'

const U32_MAX = 0xffffffff,
  IFACE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,14}$/,
  MAIL_PLAN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']),
  MAIL_PLAN_EXT_JS = new Set(['.js', '.mjs']),
  IP_NT_TOP_KEYS = new Set([
    'host_name',
    'weight',
    'warmup_started_ms',
    'pool_li',
    'ipv4_li',
    'ipv6_prefix_li'
  ]),
  IP_NT_LIST_KEYS = new Set(['pool_li', 'ipv4_li', 'ipv6_prefix_li']),
  IP_NT_PREFIX_KEYS = new Set([
    'prefix_len',
    'iface',
    'ip6_arpa_delegated',
    'enable_ndppd'
  ]),
  parseDkimVersion = (raw, label) => {
    const clean =
      typeof raw === 'number'
        ? assertSafeInt(raw, label, { min: 1, max: U32_MAX })
        : (() => {
            const text = assertCleanString(raw, label)
            if (!UINT_RE.test(text)) {
              throw Error('Invalid ' + label + ': expected positive u32')
            }
            return assertSafeInt(Number(text), label, { min: 1, max: U32_MAX })
          })()
    return clean
  },
  parseDkimKeyName = (rawKey, lineNo) => {
    const key = rawKey.trim()
    let verRaw = null
    if (key.startsWith('v')) verRaw = key.slice(1)
    else if (key.startsWith('key_')) verRaw = key.slice(4)
    if (verRaw === null || !UINT_RE.test(verRaw)) {
      throw Error('Invalid dkim.nt line ' + lineNo + ': unsupported key entry')
    }
    const ver = Number(verRaw)
    if (!Number.isSafeInteger(ver) || ver < 1 || ver > U32_MAX) {
      throw Error(
        'Invalid dkim.nt line ' + lineNo + ': invalid non-zero key version'
      )
    }
    return ver
  },
  validateStrictBool = (val, label) => {
    if (val === 'true') return true
    if (val === 'false') return false
    throw Error('Invalid ' + label + ': expected true or false')
  },
  validateNonNegU64 = (raw, label) => {
    let val
    if (typeof raw === 'bigint') {
      val = raw
    } else if (typeof raw === 'number') {
      if (!Number.isSafeInteger(raw) || raw < 0) {
        throw Error(
          'Invalid ' + label + ': expected integer in [0, ' + U64_MAX + ']'
        )
      }
      val = BigInt(raw)
    } else if (typeof raw === 'string') {
      const clean = assertCleanString(raw, label)
      if (!UINT_RE.test(clean)) {
        throw Error('Invalid ' + label + ': expected unsigned decimal integer')
      }
      val = BigInt(clean)
    } else {
      throw Error('Invalid ' + label + ': expected unsigned integer')
    }
    if (val < 0n || val > U64_MAX) {
      throw Error(
        'Invalid ' + label + ': expected integer in [0, ' + U64_MAX + ']'
      )
    }
    return val <= MAX_SAFE_BIGINT ? Number(val) : val.toString()
  },
  validateIpv4Addr = (raw, label) => {
    const clean = assertCleanString(raw, label)
    if (isIP(clean) !== 4) {
      throw Error('Invalid ' + label + ': invalid IPv4 address')
    }
    return clean
  },
  validateIpv6Prefix = (raw, label) => {
    const clean = assertCleanString(raw, label)
    if (clean.includes('/') || clean.includes('%') || /\s/.test(clean)) {
      throw Error('Invalid ' + label + ': invalid IPv6 prefix')
    }
    const candidate =
      clean.includes('::') || clean.split(':').length === 8
        ? clean
        : clean + '::'
    if (isIP(candidate) !== 6) {
      throw Error('Invalid ' + label + ': invalid IPv6 prefix')
    }
    return clean
  },
  validateIface = (raw, label, required = false) => {
    if (raw === undefined || raw === null) {
      if (required) throw Error('Invalid ' + label + ': required')
      return ''
    }
    if (typeof raw !== 'string') {
      throw Error('Invalid ' + label + ': expected string')
    }
    if (hasControlChars(raw)) {
      throw Error('Invalid ' + label + ': control characters not allowed')
    }
    const clean = raw.trim()
    if (!clean) {
      if (required) throw Error('Invalid ' + label + ': must not be empty')
      return ''
    }
    if (!IFACE_RE.test(clean)) {
      throw Error('Invalid ' + label + ': invalid interface name')
    }
    return clean
  },
  validatePrefixLen64 = (raw, label) => {
    if (raw === undefined || raw === null) return 64
    const num =
      typeof raw === 'number'
        ? assertSafeInt(raw, label, { min: 0, max: 128 })
        : (() => {
            const clean = assertCleanString(raw, label)
            if (!UINT_RE.test(clean)) {
              throw Error('Invalid ' + label + ': expected integer 64')
            }
            return Number(clean)
          })()
    if (num !== 64) {
      throw Error('Invalid ' + label + ': only /64 IPv6 prefixes are supported')
    }
    return 64
  },
  normalizeDkimEntries = (input) => {
    const pairs = []
    if (input instanceof Map) {
      for (const [ver, hex] of input.entries()) {
        pairs.push([parseDkimVersion(ver, 'dkim key version'), hex])
      }
    } else if (Array.isArray(input)) {
      for (let i = 0; i < input.length; ++i) {
        const entry = input[i]
        if (!Array.isArray(entry) || entry.length !== 2) {
          throw Error('Invalid dkim entries[' + i + ']: expected [ver, hex]')
        }
        pairs.push([
          parseDkimVersion(entry[0], 'dkim entries[' + i + '][0]'),
          entry[1]
        ])
      }
    } else if (input && typeof input === 'object') {
      for (const [rawKey, hex] of Object.entries(input)) {
        pairs.push([parseDkimKeyName(rawKey, 1), hex])
      }
    } else {
      throw Error(
        'Invalid dkim keyring input: expected Map, array of [ver, hex], or object'
      )
    }
    if (!pairs.length) {
      throw Error('Invalid dkim keyring: must contain at least one master key')
    }
    const seen = new Set(),
      normalized = []
    for (const [ver, rawHex] of pairs) {
      if (seen.has(ver)) {
        throw Error('Invalid dkim keyring: duplicate key version v' + ver)
      }
      seen.add(ver)
      normalized.push([ver, validateSrsSecretHex(rawHex, 'dkim master key')])
    }
    normalized.sort((a, b) => a[0] - b[0])
    return normalized
  },
  finalizeIpPrefix = (item) => {
    const enableNdppd = item.enableNdppd,
      prefixLen = validatePrefixLen64(item.prefixLen, 'ip.nt prefix_len'),
      iface = validateIface(item.iface, 'ip.nt iface', enableNdppd)
    return { prefixLen, iface, enableNdppd }
  }

// Render deterministic dkim.nt aligned with app/srv/src/service/config.rs.
export const anydbDkimNtBuild = (entries) => {
  const normalized = normalizeDkimEntries(entries),
    lines = ['# Managed by ops/nix/lib/anydbMailFiles.js']
  for (const [ver, hex] of normalized) {
    lines.push('v' + ver + ': ' + hex)
  }
  return lines.join('\n') + '\n'
}

// Parse and validate dkim.nt without leaking key material in errors or return values.
export const anydbDkimNtValidate = (text) => {
  if (typeof text !== 'string') {
    throw Error('Invalid dkim.nt: expected string')
  }
  if (text.includes('\0')) {
    throw Error('Invalid dkim.nt: NUL byte not allowed')
  }
  const seen = new Set(),
    lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; ++i) {
    const rawLine = lines[i],
      lineNo = i + 1,
      trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    if (hasControlChars(rawLine)) {
      throw Error(
        'Invalid dkim.nt line ' + lineNo + ': control characters not allowed'
      )
    }
    const colonIdx = trimmed.indexOf(':')
    if (colonIdx <= 0) {
      throw Error('Invalid dkim.nt line ' + lineNo + ': expected key: value')
    }
    const ver = parseDkimKeyName(trimmed.slice(0, colonIdx), lineNo)
    if (seen.has(ver)) {
      throw Error(
        'Invalid dkim.nt line ' + lineNo + ': duplicate key version v' + ver
      )
    }
    seen.add(ver)
    validateSrsSecretHex(
      trimmed.slice(colonIdx + 1),
      'dkim.nt line ' + lineNo + ' master key'
    )
  }
  if (seen.size === 0) {
    throw Error('Invalid dkim.nt: keyring contains no master keys')
  }
  const versions = Array.from(seen).sort((a, b) => a - b)
  return {
    ok: true,
    activeVer: versions[versions.length - 1],
    versions,
    count: versions.length
  }
}

// Read or persist the 32-byte DKIM master key under 0700/0600 with O_NOFOLLOW.
export const dkimKeyringEnsure = async ({
  secretDir = DEFAULT_MAIL_SECRET_DIR,
  envKey,
  activeVer = 1,
  randomBytesFn = randomBytes
} = {}) => {
  const ver = parseDkimVersion(activeVer, 'activeVer'),
    hasEnv =
      envKey !== undefined &&
      envKey !== null &&
      !(typeof envKey === 'string' && envKey.trim() === '')
  if (hasEnv) {
    const key = validateSrsSecretHex(envKey, 'dkim master key')
    return {
      key,
      activeVer: ver,
      nt: anydbDkimNtBuild([[ver, key]]),
      source: 'env',
      created: false,
      path: null
    }
  }
  const cleanDir = assertCleanString(secretDir, 'secretDir'),
    secretPath = join(cleanDir, DKIM_SECRET_FILE),
    dirExists = await assertSecretDirSafe(cleanDir, 'DKIM secret')

  if (dirExists) {
    const existing = await readRegularFileSafe(
      secretPath,
      'DKIM master key file',
      true
    )
    if (existing !== null) {
      const key = validateSrsSecretHex(existing, 'dkim master key')
      return {
        key,
        activeVer: ver,
        nt: anydbDkimNtBuild([[ver, key]]),
        source: 'file',
        created: false,
        path: secretPath
      }
    }
  } else {
    await ensureSecretDir(cleanDir, 'DKIM secret')
  }

  const key = srsSecretGenerate(randomBytesFn),
    created = await createFileExclusiveAtomic(
      secretPath,
      cleanDir,
      key + '\n',
      SECRET_FILE_MODE,
      DKIM_SECRET_FILE,
      'DKIM master key file'
    )
  if (created) {
    return {
      key,
      activeVer: ver,
      nt: anydbDkimNtBuild([[ver, key]]),
      source: 'generated',
      created: true,
      path: secretPath
    }
  }

  const winnerContent = await readRegularFileSafe(
    secretPath,
    'DKIM master key file',
    true
  )
  if (winnerContent === null) {
    throw Error(
      'DKIM master key file disappeared during initialization: ' + secretPath
    )
  }
  const winnerKey = validateSrsSecretHex(winnerContent, 'dkim master key')
  return {
    key: winnerKey,
    activeVer: ver,
    nt: anydbDkimNtBuild([[ver, winnerKey]]),
    source: 'file',
    created: false,
    path: secretPath
  }
}

// Render deterministic multi-line NestedText aligned with route/src/config.rs and ipv6-freebind.nix.
export const anydbMailIpNtBuild = (opts = {}) => {
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
    throw Error('Invalid ip.nt options: expected object')
  }
  const hostName = assertCleanString(opts.hostName, 'ip.nt host_name'),
    weight =
      opts.weight === undefined
        ? 100
        : assertSafeInt(opts.weight, 'ip.nt weight', { min: 0, max: 65535 }),
    warmupStartedMs =
      opts.warmupStartedMs === undefined || opts.warmupStartedMs === null
        ? undefined
        : validateNonNegU64(opts.warmupStartedMs, 'ip.nt warmup_started_ms')

  if (!Array.isArray(opts.poolLi) || opts.poolLi.length === 0) {
    throw Error('Invalid ip.nt pool_li: must be a non-empty array')
  }
  const poolLi = opts.poolLi.map((entry, idx) =>
      assertCleanString(entry, 'ip.nt pool_li[' + idx + ']')
    ),
    rawIpv4 = opts.ipv4Li === undefined ? [] : opts.ipv4Li,
    rawIpv6 = opts.ipv6PrefixLi === undefined ? [] : opts.ipv6PrefixLi

  if (!Array.isArray(rawIpv4)) {
    throw Error('Invalid ip.nt ipv4_li: expected array')
  }
  if (!Array.isArray(rawIpv6)) {
    throw Error('Invalid ip.nt ipv6_prefix_li: expected array')
  }
  const ipv4Li = rawIpv4.map((entry, idx) =>
      validateIpv4Addr(entry, 'ip.nt ipv4_li[' + idx + ']')
    ),
    ipv6PrefixLi = rawIpv6.map((entry, idx) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw Error(
          'Invalid ip.nt ipv6_prefix_li[' + idx + ']: expected object'
        )
      }
      const prefix = validateIpv6Prefix(
          entry.prefix,
          'ip.nt ipv6_prefix_li[' + idx + '].prefix'
        ),
        prefixLen = validatePrefixLen64(
          entry.prefixLen,
          'ip.nt ipv6_prefix_li[' + idx + '].prefix_len'
        ),
        ip6ArpaDelegated =
          entry.ip6ArpaDelegated === undefined
            ? false
            : assertBoolean(
                entry.ip6ArpaDelegated,
                'ip.nt ipv6_prefix_li[' + idx + '].ip6_arpa_delegated'
              ),
        enableNdppd =
          entry.enableNdppd === undefined
            ? false
            : assertBoolean(
                entry.enableNdppd,
                'ip.nt ipv6_prefix_li[' + idx + '].enable_ndppd'
              ),
        iface = validateIface(
          entry.iface,
          'ip.nt ipv6_prefix_li[' + idx + '].iface',
          enableNdppd
        )
      return { prefix, prefixLen, iface, ip6ArpaDelegated, enableNdppd }
    })

  if (ipv4Li.length === 0 && ipv6PrefixLi.length === 0) {
    throw Error('Invalid ip.nt: requires at least one IPv4 or IPv6 prefix')
  }

  const lines = [
    '# Managed by ops/nix/lib/anydbMailFiles.js',
    'host_name: ' + hostName,
    'weight: ' + String(weight)
  ]
  if (warmupStartedMs !== undefined) {
    lines.push('warmup_started_ms: ' + String(warmupStartedMs))
  }
  lines.push('pool_li:')
  for (const pool of poolLi) lines.push('  - ' + pool)
  if (ipv4Li.length) {
    lines.push('ipv4_li:')
    for (const addr of ipv4Li) lines.push('  - ' + addr)
  }
  if (ipv6PrefixLi.length) {
    lines.push('ipv6_prefix_li:')
    for (const item of ipv6PrefixLi) {
      lines.push('  - prefix: ' + item.prefix)
      lines.push('    prefix_len: ' + String(item.prefixLen))
      if (item.iface) lines.push('    iface: ' + item.iface)
      lines.push(
        '    ip6_arpa_delegated: ' + (item.ip6ArpaDelegated ? 'true' : 'false')
      )
      lines.push('    enable_ndppd: ' + (item.enableNdppd ? 'true' : 'false'))
    }
  }
  return lines.join('\n') + '\n'
}

// Parse and validate ip.nt against route/src/config.rs and ipv6-freebind.nix without echoing IPs.
export const anydbMailIpNtValidate = (text) => {
  if (typeof text !== 'string') {
    throw Error('Invalid ip.nt: expected string')
  }
  if (text.includes('\0')) {
    throw Error('Invalid ip.nt: NUL byte not allowed')
  }
  const seenKeys = new Set(),
    poolLi = [],
    lines = text.split(/\r?\n/)
  let hostName = null,
    weight = 100,
    warmupStartedMs = null,
    ipv4Count = 0,
    ipv6PrefixCount = 0,
    enableNdppd = false,
    section = '',
    itemIndent = 0,
    currentPrefix = null,
    currentPrefixSeen = null

  const flushPrefix = () => {
    if (!currentPrefix) return
    const finalized = finalizeIpPrefix(currentPrefix)
    if (finalized.enableNdppd) enableNdppd = true
    ipv6PrefixCount += 1
    currentPrefix = null
    currentPrefixSeen = null
  }

  for (let i = 0; i < lines.length; ++i) {
    const rawLine = lines[i],
      lineNo = i + 1,
      trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    if (hasControlChars(rawLine)) {
      throw Error(
        'Invalid ip.nt line ' + lineNo + ': control characters not allowed'
      )
    }
    const indent = rawLine.length - rawLine.trimStart().length
    if (rawLine.startsWith('\t') || rawLine.slice(0, indent).includes('\t')) {
      throw Error(
        'Invalid ip.nt line ' + lineNo + ': tab indentation not allowed'
      )
    }
    if (indent === 0) {
      flushPrefix()
      const colonIdx = trimmed.indexOf(':')
      if (colonIdx <= 0) {
        throw Error('Invalid ip.nt line ' + lineNo + ': expected key: value')
      }
      const key = trimmed.slice(0, colonIdx).trim(),
        value = trimmed.slice(colonIdx + 1).trim()
      if (!IP_NT_TOP_KEYS.has(key)) {
        throw Error('Invalid ip.nt line ' + lineNo + ': unknown field')
      }
      if (seenKeys.has(key)) {
        throw Error(
          'Invalid ip.nt line ' + lineNo + ': duplicate field "' + key + '"'
        )
      }
      seenKeys.add(key)
      if (IP_NT_LIST_KEYS.has(key)) {
        if (value !== '') {
          throw Error(
            'Invalid ip.nt line ' + lineNo + ': ' + key + ' must be a list'
          )
        }
        section = key
        continue
      }
      section = ''
      if (key === 'host_name') {
        hostName = assertCleanString(
          value,
          'ip.nt line ' + lineNo + ' host_name'
        )
      } else if (key === 'weight') {
        if (!UINT_RE.test(value)) {
          throw Error('Invalid ip.nt line ' + lineNo + ': invalid weight')
        }
        weight = assertSafeInt(
          Number(value),
          'ip.nt line ' + lineNo + ' weight',
          {
            min: 0,
            max: 65535
          }
        )
      } else if (key === 'warmup_started_ms') {
        warmupStartedMs = validateNonNegU64(
          value,
          'ip.nt line ' + lineNo + ' warmup_started_ms'
        )
      }
      continue
    }

    if (section === 'pool_li') {
      if (!trimmed.startsWith('- ')) {
        throw Error(
          'Invalid ip.nt line ' + lineNo + ': pool_li item must start with "- "'
        )
      }
      poolLi.push(
        assertCleanString(
          trimmed.slice(2),
          'ip.nt line ' + lineNo + ' pool_li item'
        )
      )
      continue
    }
    if (section === 'ipv4_li') {
      if (!trimmed.startsWith('- ')) {
        throw Error(
          'Invalid ip.nt line ' + lineNo + ': ipv4_li item must start with "- "'
        )
      }
      validateIpv4Addr(trimmed.slice(2), 'ip.nt line ' + lineNo + ' ipv4')
      ipv4Count += 1
      continue
    }
    if (section === 'ipv6_prefix_li') {
      if (trimmed.startsWith('- ')) {
        flushPrefix()
        const rest = trimmed.slice(2),
          colonIdx = rest.indexOf(':')
        if (colonIdx <= 0) {
          throw Error(
            'Invalid ip.nt line ' +
              lineNo +
              ': prefix item expects prefix: value'
          )
        }
        const key = rest.slice(0, colonIdx).trim(),
          val = rest.slice(colonIdx + 1).trim()
        if (key !== 'prefix') {
          throw Error(
            'Invalid ip.nt line ' +
              lineNo +
              ': prefix item must start with prefix'
          )
        }
        validateIpv6Prefix(val, 'ip.nt line ' + lineNo + ' prefix')
        itemIndent = indent
        currentPrefix = {
          prefixLen: '64',
          iface: '',
          enableNdppd: false
        }
        currentPrefixSeen = new Set()
        continue
      }
      if (!currentPrefix || indent <= itemIndent) {
        throw Error(
          'Invalid ip.nt line ' +
            lineNo +
            ': unexpected indented line in ipv6_prefix_li'
        )
      }
      const colonIdx = trimmed.indexOf(':')
      if (colonIdx <= 0) {
        throw Error(
          'Invalid ip.nt line ' +
            lineNo +
            ': prefix attribute expects key: value'
        )
      }
      const key = trimmed.slice(0, colonIdx).trim(),
        val = trimmed.slice(colonIdx + 1).trim()
      if (!IP_NT_PREFIX_KEYS.has(key)) {
        throw Error(
          'Invalid ip.nt line ' + lineNo + ': unknown prefix attribute'
        )
      }
      if (currentPrefixSeen.has(key)) {
        throw Error(
          'Invalid ip.nt line ' +
            lineNo +
            ': duplicate prefix attribute "' +
            key +
            '"'
        )
      }
      currentPrefixSeen.add(key)
      if (key === 'prefix_len') {
        currentPrefix.prefixLen = val
      } else if (key === 'iface') {
        currentPrefix.iface = val
      } else if (key === 'ip6_arpa_delegated') {
        validateStrictBool(val, 'ip.nt line ' + lineNo + ' ip6_arpa_delegated')
      } else if (key === 'enable_ndppd') {
        currentPrefix.enableNdppd = validateStrictBool(
          val,
          'ip.nt line ' + lineNo + ' enable_ndppd'
        )
      }
      continue
    }
    throw Error('Invalid ip.nt line ' + lineNo + ': indented line outside list')
  }
  flushPrefix()

  if (!seenKeys.has('host_name') || !hostName) {
    throw Error('Invalid ip.nt: missing host_name')
  }
  if (poolLi.length === 0) {
    throw Error('Invalid ip.nt: missing pool_li')
  }
  if (ipv4Count === 0 && ipv6PrefixCount === 0) {
    throw Error('Invalid ip.nt: requires at least one address')
  }
  return {
    ok: true,
    hostName,
    weight,
    warmupStartedMs,
    poolLi,
    ipv4Count,
    ipv6PrefixCount,
    enableNdppd
  }
}

const isPlainObject = (val) =>
  typeof val === 'object' &&
  val !== null &&
  !Array.isArray(val) &&
  !(val instanceof Map)

export const assertMailNodeNtU32 = (
  text,
  hostName = '',
  label = 'mail plan nodeNt'
) => {
  const prefix = 'Invalid ' + label + (hostName ? ' for ' + hostName : '')
  if (typeof text !== 'string' || !text.trim() || text.includes('\0')) {
    throw Error(prefix)
  }
  let found = false
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; ++i) {
    const rawLine = lines[i],
      lineNo = i + 1
    if (hasControlChars(rawLine)) {
      throw Error(
        prefix + ' line ' + lineNo + ': control characters not allowed'
      )
    }
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    if (rawLine !== rawLine.trimStart()) continue
    const colonIdx = trimmed.indexOf(':')
    if (colonIdx <= 0) continue
    if (trimmed.slice(0, colonIdx).trim() !== 'node_id') continue
    if (found) {
      throw Error(prefix + ': duplicate node_id')
    }
    const valRaw = trimmed.slice(colonIdx + 1).trim()
    if (!UINT_RE.test(valRaw)) {
      throw Error(prefix + ': node_id must be a positive u32 integer')
    }
    const id = Number(valRaw)
    if (!Number.isSafeInteger(id) || id < 1 || id > U32_MAX) {
      throw Error(prefix + ': node_id must be a positive u32 integer')
    }
    if ((id & 0xff) === 0) {
      throw Error(
        prefix +
          ': node-id ' +
          id +
          ' must leave a non-zero 255 pid projection (low 8 bits non-zero)'
      )
    }
    found = true
  }
  if (!found) {
    throw Error(prefix + ': missing positive u32 node_id')
  }
}

const validateMailPlanEntry = (hostName, entry) => {
  if (!isPlainObject(entry)) {
    throw Error('Invalid mail plan entry for ' + hostName + ': expected object')
  }
  anydbMailNtValidate(entry.mailNt)
  anydbMailIpNtValidate(entry.ipNt)
  anydbDkimNtValidate(entry.dkimNt)
  const normalized = {
    mailNt: entry.mailNt,
    ipNt: entry.ipNt,
    dkimNt: entry.dkimNt
  }
  if (entry.nodeNt !== undefined && entry.nodeNt !== null) {
    assertMailNodeNtU32(entry.nodeNt, hostName)
    normalized.nodeNt = entry.nodeNt
  }
  if (entry.nodeId !== undefined && entry.nodeId !== null) {
    if (
      !Number.isSafeInteger(entry.nodeId) ||
      entry.nodeId < 1 ||
      entry.nodeId > U32_MAX
    ) {
      throw Error(
        'Invalid mail plan nodeId for ' +
          hostName +
          ': expected positive u32 integer'
      )
    }
    if ((entry.nodeId & 0xff) === 0) {
      throw Error(
        'Invalid mail plan nodeId for ' +
          hostName +
          ': node-id ' +
          entry.nodeId +
          ' must leave a non-zero 255 pid projection (low 8 bits non-zero)'
      )
    }
    normalized.nodeId = entry.nodeId
  }
  for (const field of ['adminListen', 'peerListen']) {
    const val = entry[field]
    if (val !== undefined && val !== null) {
      normalized[field] = assertCleanString(
        val,
        'mail plan ' + field + ' for ' + hostName
      )
    }
  }
  if (entry.adminUds !== undefined && entry.adminUds !== null) {
    const clean = assertCleanString(
      entry.adminUds,
      'mail plan adminUds for ' + hostName
    )
    if (!clean.startsWith('/') || /\s/.test(clean)) {
      throw Error(
        'Invalid mail plan adminUds for ' +
          hostName +
          ': must be an absolute path'
      )
    }
    normalized.adminUds = clean
  }
  return normalized
}

// Validate a mail plan Map or plain object without echoing secrets, IPs, or emails.
export const mailPlanValidate = (rawPlan) => {
  const pairs = []
  if (rawPlan instanceof Map) {
    for (const [k, v] of rawPlan.entries()) pairs.push([k, v])
  } else if (isPlainObject(rawPlan)) {
    for (const [k, v] of Object.entries(rawPlan)) pairs.push([k, v])
  } else {
    throw Error('Invalid mail plan: expected object or Map')
  }
  if (!pairs.length) {
    throw Error('Invalid mail plan: must contain at least one host entry')
  }
  const out = new Map()
  for (const [rawKey, entry] of pairs) {
    const hostName = assertCleanString(rawKey, 'mail plan host name')
    if (MAIL_PLAN_PROTO_KEYS.has(hostName)) {
      throw Error('Invalid mail plan host name')
    }
    if (out.has(hostName)) {
      throw Error('Invalid mail plan: duplicate host entry ' + hostName)
    }
    out.set(hostName, validateMailPlanEntry(hostName, entry))
  }
  return out
}

// Safely load and validate a JSON or JS/MJS mail plan file, failing closed on missing/symlink/invalid files.
export const mailPlanLoad = async (rawPath) => {
  const cleanPath = assertCleanString(rawPath, 'mail plan path'),
    absPath = resolve(cleanPath)
  let info
  try {
    info = await lstat(absPath)
  } catch (err) {
    throw Error(
      'Failed to access mail plan file: ' +
        (err && typeof err === 'object' && 'code' in err
          ? String(err.code)
          : 'unavailable')
    )
  }
  if (info.isSymbolicLink()) {
    throw Error('Refusing symlink mail plan file')
  }
  if (!info.isFile()) {
    throw Error('Invalid mail plan path: expected regular file')
  }
  const ext = extname(absPath).toLowerCase()
  if (ext === '.json') {
    const fh = await open(absPath, constants.O_RDONLY | constants.O_NOFOLLOW)
    let rawText
    try {
      const fdStat = await fh.stat()
      if (!fdStat.isFile()) {
        throw Error('Invalid mail plan path: expected regular file')
      }
      rawText = await fh.readFile('utf8')
    } finally {
      await fh.close()
    }
    let parsed
    try {
      parsed = JSON.parse(rawText)
    } catch {
      throw Error('Invalid mail plan JSON: failed to parse')
    }
    return mailPlanValidate(parsed)
  }
  if (MAIL_PLAN_EXT_JS.has(ext)) {
    let mod
    try {
      mod = await import(pathToFileURL(absPath).href)
    } catch {
      throw Error('Invalid mail plan module: failed to load')
    }
    if (!Object.prototype.hasOwnProperty.call(mod, 'default')) {
      throw Error('Invalid mail plan module: missing default export')
    }
    return mailPlanValidate(mod.default)
  }
  throw Error('Invalid mail plan file extension: expected .json, .js, or .mjs')
}
