import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, open, rm } from 'node:fs/promises'
import { isIP } from 'node:net'
import { dirname, join } from 'node:path'

export const DEFAULT_MAIL_SECRET_DIR = '/etc/ops/anydb-mail',
  SRS_SECRET_FILE = 'srs_secret.hex',
  DEFAULT_MAIL_PORT_LI = Object.freeze([25, 465, 587])

const SECRET_DIR_MODE = 0o700,
  SECRET_FILE_MODE = 0o600,
  SRS_HEX_BYTES = 32,
  SRS_HEX_LEN = 64,
  SRS_GEN_MAX_ATTEMPTS = 8,
  HEX_64_RE = /^[0-9a-fA-F]{64}$/,
  ALL_ZERO_64_RE = /^0{64}$/,
  UINT_RE = /^\d+$/,
  U64_MAX = 18446744073709551615n,
  MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER),
  IPV6_SOCKET_PREFIX_RE = /^\[[^\]]+\]:\d+$/,
  INLINE_LIST_PREFIX_RE = /^\[.*\]/,
  isInlineListValue = (key, val) => {
    if (!val.startsWith('[')) return false
    if (key === 'forward_http_listen' && IPV6_SOCKET_PREFIX_RE.test(val)) {
      return false
    }
    return INLINE_LIST_PREFIX_RE.test(val)
  },
  hasControlChars = (val) => {
    for (let i = 0; i < val.length; i++) {
      const code = val.charCodeAt(i)
      if (code <= 0x1f || code === 0x7f) return true
    }
    return false
  },
  KNOWN_MAIL_NT_KEYS = new Set([
    'enabled',
    'hostname',
    'port_li',
    'ports',
    'max_msg_byte',
    'auth_cache_ttl_ms',
    'auth_cache_max_byte',
    'outbound_concurrency',
    'tls_cert_path',
    'tls_cert',
    'tls_key_path',
    'tls_key',
    'tls_enabled',
    'mem_budget_byte',
    'max_received_hops',
    'max_internal_forward_hops',
    'loop_dedup_ttl_ms',
    'strict_dmarc_temp_err',
    'srs_secret',
    'fbl_local_parts',
    'trusted_fbl_domains',
    'bucket_resource_id',
    'forward_http_listen',
    'forward_http_trust_proxy',
    'public_base_url'
  ]),
  MAIL_NT_LIST_KEYS = new Set([
    'port_li',
    'ports',
    'fbl_local_parts',
    'trusted_fbl_domains'
  ]),
  MAIL_NT_NON_NEG_INT_SPECS = [
    ['maxMsgByte', 'max_msg_byte', { min: 1 }],
    ['authCacheTtlMs', 'auth_cache_ttl_ms', { min: 0 }],
    ['authCacheMaxByte', 'auth_cache_max_byte', { min: 0 }],
    ['outboundConcurrency', 'outbound_concurrency', { min: 0, max: 65535 }],
    ['memBudgetByte', 'mem_budget_byte', { min: 0 }],
    ['maxReceivedHops', 'max_received_hops', { min: 0 }],
    ['maxInternalForwardHops', 'max_internal_forward_hops', { min: 0 }],
    ['loopDedupTtlMs', 'loop_dedup_ttl_ms', { min: 0 }]
  ],
  MAIL_NT_ALIAS_PAIRS = [
    ['port_li', 'ports'],
    ['tls_cert_path', 'tls_cert'],
    ['tls_key_path', 'tls_key']
  ],
  assertNoControlChars = (val, label) => {
    if (hasControlChars(val)) {
      throw Error('Invalid ' + label + ': control characters not allowed')
    }
  },
  assertCleanString = (raw, label) => {
    if (typeof raw !== 'string') {
      throw Error('Invalid ' + label + ': expected string')
    }
    if (hasControlChars(raw)) {
      throw Error('Invalid ' + label + ': control characters not allowed')
    }
    const trimmed = raw.trim()
    if (!trimmed) {
      throw Error('Invalid ' + label + ': must not be empty')
    }
    return trimmed
  },
  assertBoolean = (val, label) => {
    if (typeof val !== 'boolean') {
      throw Error('Invalid ' + label + ': expected boolean')
    }
    return val
  },
  parseNtBool = (raw, label) => {
    const clean = assertCleanString(raw, label)
    if (clean === 'true' || clean === 'yes' || clean === '1') return true
    if (clean === 'false' || clean === 'no' || clean === '0') return false
    throw Error('Invalid ' + label + ': expected boolean value')
  },
  assertSafeInt = (
    val,
    label,
    { min = 0, max = Number.MAX_SAFE_INTEGER } = {}
  ) => {
    if (
      typeof val !== 'number' ||
      !Number.isSafeInteger(val) ||
      val < min ||
      val > max
    ) {
      throw Error(
        'Invalid ' +
          label +
          ': expected safe integer in [' +
          min +
          ', ' +
          max +
          ']'
      )
    }
    return val
  },
  parseNtSafeInt = (raw, label, bounds) => {
    const clean = assertCleanString(raw, label)
    if (!UINT_RE.test(clean)) {
      throw Error('Invalid ' + label + ': expected unsigned integer')
    }
    const num = Number(clean)
    return assertSafeInt(num, label, bounds)
  },
  // Validate a positive u64 (1..=18446744073709551615) without losing precision above MAX_SAFE_INTEGER.
  assertPositiveU64 = (raw, label) => {
    let val
    if (typeof raw === 'bigint') {
      val = raw
    } else if (typeof raw === 'number') {
      if (!Number.isSafeInteger(raw) || raw < 1) {
        throw Error(
          'Invalid ' + label + ': expected integer in [1, ' + U64_MAX + ']'
        )
      }
      val = BigInt(raw)
    } else if (typeof raw === 'string') {
      const clean = assertCleanString(raw, label)
      if (!UINT_RE.test(clean)) {
        throw Error('Invalid ' + label + ': expected positive decimal integer')
      }
      val = BigInt(clean)
    } else {
      throw Error('Invalid ' + label + ': expected positive integer')
    }
    if (val < 1n || val > U64_MAX) {
      throw Error(
        'Invalid ' + label + ': expected integer in [1, ' + U64_MAX + ']'
      )
    }
    return val <= MAX_SAFE_BIGINT ? Number(val) : val.toString()
  },
  validatePortList = (portLi, label = 'port_li') => {
    if (!Array.isArray(portLi) || portLi.length === 0) {
      throw Error('Invalid ' + label + ': must be a non-empty array')
    }
    return portLi.map((entry, idx) =>
      assertSafeInt(entry, label + '[' + idx + ']', { min: 1, max: 65535 })
    )
  },
  validateStringList = (items, label) => {
    if (!Array.isArray(items)) {
      throw Error('Invalid ' + label + ': expected array')
    }
    return items.map((entry, idx) => {
      const clean = assertCleanString(
        entry,
        label + '[' + idx + ']'
      ).toLowerCase()
      if (clean.includes(',')) {
        throw Error('Invalid ' + label + '[' + idx + ']: commas not allowed')
      }
      return clean
    })
  },
  validateSocketAddr = (raw, label) => {
    const clean = assertCleanString(raw, label)
    let host = '',
      portStr = ''
    if (clean.startsWith('[')) {
      const closeIdx = clean.indexOf(']')
      if (closeIdx < 0 || clean[closeIdx + 1] !== ':') {
        throw Error('Invalid ' + label + ': expected [ipv6]:port')
      }
      host = clean.slice(1, closeIdx)
      portStr = clean.slice(closeIdx + 2)
      if (isIP(host) !== 6) {
        throw Error('Invalid ' + label + ': invalid IPv6 address')
      }
    } else {
      const colonIdx = clean.lastIndexOf(':')
      if (colonIdx <= 0) {
        throw Error('Invalid ' + label + ': expected host:port')
      }
      host = clean.slice(0, colonIdx)
      portStr = clean.slice(colonIdx + 1)
      if (isIP(host) !== 4) {
        throw Error('Invalid ' + label + ': invalid IPv4 address')
      }
    }
    if (!UINT_RE.test(portStr)) {
      throw Error('Invalid ' + label + ': invalid port')
    }
    const port = Number(portStr)
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
      throw Error('Invalid ' + label + ': port out of range')
    }
    return clean
  },
  validatePublicBaseUrl = (raw, label = 'public_base_url') => {
    const clean = assertCleanString(raw, label).replace(/\/+$/, '')
    if (!clean.startsWith('https://') && !clean.startsWith('http://')) {
      throw Error('Invalid ' + label + ': must start with http:// or https://')
    }
    let parsed
    try {
      parsed = new URL(clean)
    } catch {
      throw Error('Invalid ' + label + ': malformed URL')
    }
    if (!parsed.hostname) {
      throw Error('Invalid ' + label + ': missing host')
    }
    return clean
  },
  validateTlsPair = (certPath, keyPath, tlsEnabled) => {
    const hasCert =
        certPath !== undefined && certPath !== null && certPath !== '',
      hasKey = keyPath !== undefined && keyPath !== null && keyPath !== ''
    if (hasCert !== hasKey) {
      throw Error('tls_cert_path and tls_key_path must be specified together')
    }
    const cert = hasCert ? assertCleanString(certPath, 'tls_cert_path') : null,
      key = hasKey ? assertCleanString(keyPath, 'tls_key_path') : null
    if (tlsEnabled === true && (!cert || !key)) {
      throw Error('tls_enabled requires tls_cert_path and tls_key_path')
    }
    return { cert, key }
  },
  createFileExclusiveAtomic = async (
    targetPath,
    dir,
    content,
    mode,
    tmpPrefix = SRS_SECRET_FILE,
    label = 'SRS secret file'
  ) => {
    const tmpPath = join(
      dir,
      '.' +
        tmpPrefix +
        '.' +
        process.pid +
        '.' +
        randomBytes(6).toString('hex') +
        '.tmp'
    )
    let tmpCreated = false
    try {
      const fh = await open(
        tmpPath,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        mode
      )
      tmpCreated = true
      try {
        await fh.writeFile(content, 'utf8')
        await fh.chmod(mode)
        const st = await fh.stat()
        if ((st.mode & 0o777) !== mode) {
          throw Error(
            'Failed to enforce 0' + mode.toString(8) + ' mode on ' + label
          )
        }
        await fh.sync()
      } finally {
        await fh.close()
      }
      try {
        await link(tmpPath, targetPath)
      } catch (err) {
        if (err?.code === 'EEXIST') return false
        throw err
      }
      return true
    } finally {
      if (tmpCreated) {
        await rm(tmpPath, { force: true }).catch(() => {})
      }
    }
  },
  classifyDirOpenError = async (secretDir, err, label = 'SRS secret') => {
    if (err?.code === 'ELOOP') {
      return Error('Refusing symlink ' + label + ' directory: ' + secretDir)
    }
    if (err?.code === 'ENOTDIR') {
      try {
        const st = await lstat(secretDir)
        if (st.isSymbolicLink()) {
          return Error('Refusing symlink ' + label + ' directory: ' + secretDir)
        }
      } catch {
        // Fall through to non-directory error when lstat fails during rejection.
      }
      return Error('Refusing non-directory ' + label + ' path: ' + secretDir)
    }
    return err
  },
  ensureSecretDir = async (secretDir, label = 'SRS secret') => {
    let created = false
    try {
      await mkdir(secretDir, { mode: SECRET_DIR_MODE })
      created = true
    } catch (err) {
      if (err?.code === 'ENOENT') {
        const parent = dirname(secretDir)
        if (parent && parent !== secretDir) {
          await mkdir(parent, { recursive: true, mode: SECRET_DIR_MODE })
        }
        try {
          await mkdir(secretDir, { mode: SECRET_DIR_MODE })
          created = true
        } catch (retryErr) {
          if (retryErr?.code !== 'EEXIST') throw retryErr
        }
      } else if (err?.code !== 'EEXIST') {
        throw err
      }
    }

    if (created) {
      let dirFh
      try {
        dirFh = await open(
          secretDir,
          constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
        )
      } catch (err) {
        throw await classifyDirOpenError(secretDir, err, label)
      }
      try {
        await dirFh.chmod(SECRET_DIR_MODE)
        const st = await dirFh.stat()
        if (!st.isDirectory() || (st.mode & 0o777) !== SECRET_DIR_MODE) {
          throw Error('Failed to enforce 0700 mode on ' + label + ' directory')
        }
      } finally {
        await dirFh.close()
      }
      return
    }

    if (!(await assertSecretDirSafe(secretDir, label))) {
      throw Error('Failed to create ' + label + ' directory: ' + secretDir)
    }
  },
  parseMailNtMapping = (text) => {
    if (typeof text !== 'string') {
      throw Error('Invalid mail.nt: expected string')
    }
    if (text.includes('\0')) {
      throw Error('Invalid mail.nt: NUL byte not allowed')
    }
    const entries = new Map(),
      lines = text.split(/\r?\n/)
    let currentListKey = null,
      currentListIndent = null
    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i],
        lineNo = i + 1
      if (!rawLine.trim() || rawLine.trimStart().startsWith('#')) {
        continue
      }
      const indentMatch = /^( *)/.exec(rawLine),
        indent = indentMatch ? indentMatch[1].length : 0
      if (rawLine.startsWith('\t') || (indent > 0 && rawLine.includes('\t'))) {
        throw Error(
          'Invalid mail.nt line ' + lineNo + ': tab indentation not allowed'
        )
      }
      if (indent > 0) {
        if (!currentListKey) {
          throw Error(
            'Invalid mail.nt line ' + lineNo + ': unexpected indentation'
          )
        }
        if (currentListIndent === null) {
          currentListIndent = indent
        } else if (indent !== currentListIndent) {
          throw Error(
            'Invalid mail.nt line ' + lineNo + ': inconsistent list indentation'
          )
        }
        const trimmed = rawLine.trim()
        if (!trimmed.startsWith('- ')) {
          throw Error(
            'Invalid mail.nt line ' +
              lineNo +
              ': expected list item "- <value>"'
          )
        }
        const item = trimmed.slice(2).trim()
        if (hasControlChars(item)) {
          throw Error(
            'Invalid mail.nt line ' +
              lineNo +
              ': control characters not allowed'
          )
        }
        if (!item) {
          throw Error('Invalid mail.nt line ' + lineNo + ': empty list item')
        }
        if (isInlineListValue(currentListKey, item)) {
          throw Error(
            'Invalid mail.nt line ' +
              lineNo +
              ': inline list not allowed for "' +
              currentListKey +
              '"'
          )
        }
        entries.get(currentListKey).push(item)
        continue
      }
      currentListKey = null
      currentListIndent = null
      const colonIdx = rawLine.indexOf(':')
      if (colonIdx <= 0) {
        throw Error(
          'Invalid mail.nt line ' + lineNo + ': expected "key: value"'
        )
      }
      const key = rawLine.slice(0, colonIdx).trim(),
        rest = rawLine.slice(colonIdx + 1)
      if (!KNOWN_MAIL_NT_KEYS.has(key)) {
        throw Error('Invalid mail.nt line ' + lineNo + ': unknown field')
      }
      if (entries.has(key)) {
        throw Error(
          'Invalid mail.nt line ' + lineNo + ': duplicate field "' + key + '"'
        )
      }
      const trimmedVal = rest.trim()
      if (trimmedVal === '') {
        if (!MAIL_NT_LIST_KEYS.has(key)) {
          entries.set(key, '')
          continue
        }
        entries.set(key, [])
        currentListKey = key
        continue
      }
      if (isInlineListValue(key, trimmedVal)) {
        throw Error(
          'Invalid mail.nt line ' +
            lineNo +
            ': inline list not allowed for "' +
            key +
            '"'
        )
      }
      if (hasControlChars(trimmedVal)) {
        throw Error(
          'Invalid mail.nt line ' + lineNo + ': control characters not allowed'
        )
      }
      entries.set(key, trimmedVal)
    }
    return entries
  }

export {
  SECRET_FILE_MODE,
  UINT_RE,
  U64_MAX,
  MAX_SAFE_BIGINT,
  assertBoolean,
  assertCleanString,
  assertSafeInt,
  createFileExclusiveAtomic,
  ensureSecretDir,
  hasControlChars
}

// Validate that an existing secret directory is non-symlink, a directory, and private (0700 or stricter).
export const assertSecretDirSafe = async (secretDir, label = 'SRS secret') => {
  let fh
  try {
    fh = await open(
      secretDir,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
    )
  } catch (err) {
    if (err?.code === 'ENOENT') return false
    throw await classifyDirOpenError(secretDir, err, label)
  }
  try {
    const st = await fh.stat()
    if (!st.isDirectory()) {
      throw Error('Refusing non-directory ' + label + ' path: ' + secretDir)
    }
    if ((st.mode & 0o077) !== 0) {
      throw Error(
        'Refusing insecure permissions on ' +
          label +
          ' directory: expected no group/other access'
      )
    }
    return true
  } finally {
    await fh.close()
  }
}

// Read a regular file without following symlinks and optionally enforce no group/other permissions.
export const readRegularFileSafe = async (
  filePath,
  label,
  requirePrivate = false
) => {
  let fh
  try {
    fh = await open(
      filePath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    )
  } catch (err) {
    if (err?.code === 'ENOENT') return null
    if (err?.code === 'ELOOP') {
      throw Error('Refusing symlink ' + label + ': ' + filePath)
    }
    throw err
  }
  try {
    const st = await fh.stat()
    if (!st.isFile()) {
      throw Error('Refusing non-regular ' + label + ': ' + filePath)
    }
    if (requirePrivate && (st.mode & 0o077) !== 0) {
      throw Error(
        'Refusing insecure permissions on ' +
          label +
          ': expected no group/other access'
      )
    }
    return await fh.readFile('utf8')
  } finally {
    await fh.close()
  }
}

// Validate a 64-character hex secret without echoing the input in errors.
export const validateSrsSecretHex = (raw, label = 'srs_secret') => {
  if (typeof raw !== 'string') {
    throw Error('Invalid ' + label + ': expected 64-character hex string')
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    throw Error('Invalid ' + label + ': must not be empty')
  }
  if (trimmed.startsWith('0x') || trimmed.startsWith('0X')) {
    throw Error('Invalid ' + label + ': 0x prefix not allowed')
  }
  if (!HEX_64_RE.test(trimmed)) {
    throw Error('Invalid ' + label + ': must be 64 ASCII hex characters')
  }
  if (ALL_ZERO_64_RE.test(trimmed)) {
    throw Error('Invalid ' + label + ': must not be all-zero')
  }
  return trimmed.toLowerCase()
}

// Generate a non-zero 32-byte random SRS secret with bounded retry protection.
export const srsSecretGenerate = (randomBytesFn = randomBytes) => {
  for (let attempt = 0; attempt < SRS_GEN_MAX_ATTEMPTS; attempt++) {
    const raw = randomBytesFn(SRS_HEX_BYTES)
    if (!raw || raw.byteLength !== SRS_HEX_BYTES) {
      throw Error('Invalid random source: expected 32 bytes for srs_secret')
    }
    const hex = Buffer.from(raw).toString('hex').toLowerCase()
    if (hex.length !== SRS_HEX_LEN) {
      throw Error('Invalid generated srs_secret length')
    }
    if (!ALL_ZERO_64_RE.test(hex)) {
      return validateSrsSecretHex(hex)
    }
  }
  throw Error(
    'Failed to generate non-zero srs_secret after ' +
      SRS_GEN_MAX_ATTEMPTS +
      ' attempts'
  )
}

// Read or persist the shared 32-byte SRS HMAC secret under strict permissions.
export const srsSecretEnsure = async ({
  secretDir = DEFAULT_MAIL_SECRET_DIR,
  envSecret,
  randomBytesFn = randomBytes
} = {}) => {
  const hasEnv =
    envSecret !== undefined &&
    envSecret !== null &&
    !(typeof envSecret === 'string' && envSecret.trim() === '')
  if (hasEnv) {
    return {
      secret: validateSrsSecretHex(envSecret),
      source: 'env',
      created: false,
      path: null
    }
  }
  const cleanDir = assertCleanString(secretDir, 'secretDir'),
    secretPath = join(cleanDir, SRS_SECRET_FILE),
    dirExists = await assertSecretDirSafe(cleanDir)

  if (dirExists) {
    const existing = await readRegularFileSafe(
      secretPath,
      'SRS secret file',
      true
    )
    if (existing !== null) {
      return {
        secret: validateSrsSecretHex(existing),
        source: 'file',
        created: false,
        path: secretPath
      }
    }
  } else {
    await ensureSecretDir(cleanDir)
  }

  const secret = srsSecretGenerate(randomBytesFn),
    created = await createFileExclusiveAtomic(
      secretPath,
      cleanDir,
      secret + '\n',
      SECRET_FILE_MODE
    )
  if (created) {
    return {
      secret,
      source: 'generated',
      created: true,
      path: secretPath
    }
  }

  const winnerContent = await readRegularFileSafe(
    secretPath,
    'SRS secret file',
    true
  )
  if (winnerContent === null) {
    throw Error(
      'SRS secret file disappeared during initialization: ' + secretPath
    )
  }
  return {
    secret: validateSrsSecretHex(winnerContent),
    source: 'file',
    created: false,
    path: secretPath
  }
}

// Render a deterministic NestedText configuration aligned with MailServiceDirCfg.
export const anydbMailNtBuild = (opts = {}) => {
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
    throw Error('Invalid mail config options: expected object')
  }
  const enabled =
      opts.enabled === undefined
        ? true
        : assertBoolean(opts.enabled, 'enabled'),
    hostname = assertCleanString(opts.hostname, 'hostname'),
    portLi = validatePortList(
      opts.portLi === undefined ? [...DEFAULT_MAIL_PORT_LI] : opts.portLi,
      'port_li'
    ),
    srsSecret = validateSrsSecretHex(opts.srsSecret),
    tlsEnabled =
      opts.tlsEnabled === undefined
        ? undefined
        : assertBoolean(opts.tlsEnabled, 'tls_enabled'),
    strictDmarcTempErr =
      opts.strictDmarcTempErr === undefined
        ? undefined
        : assertBoolean(opts.strictDmarcTempErr, 'strict_dmarc_temp_err'),
    forwardHttpTrustProxy =
      opts.forwardHttpTrustProxy === undefined
        ? undefined
        : assertBoolean(opts.forwardHttpTrustProxy, 'forward_http_trust_proxy'),
    { cert: tlsCertPath, key: tlsKeyPath } = validateTlsPair(
      opts.tlsCertPath,
      opts.tlsKeyPath,
      tlsEnabled
    ),
    bucketResourceId = assertPositiveU64(
      opts.bucketResourceId,
      'bucket_resource_id'
    ),
    forwardHttpListen =
      opts.forwardHttpListen === undefined ||
      opts.forwardHttpListen === null ||
      opts.forwardHttpListen === ''
        ? undefined
        : validateSocketAddr(opts.forwardHttpListen, 'forward_http_listen'),
    publicBaseUrl =
      opts.publicBaseUrl === undefined ||
      opts.publicBaseUrl === null ||
      opts.publicBaseUrl === ''
        ? undefined
        : validatePublicBaseUrl(opts.publicBaseUrl, 'public_base_url'),
    fblLocalParts =
      opts.fblLocalParts === undefined
        ? []
        : validateStringList(opts.fblLocalParts, 'fbl_local_parts'),
    trustedFblDomains =
      opts.trustedFblDomains === undefined
        ? []
        : validateStringList(opts.trustedFblDomains, 'trusted_fbl_domains')

  assertNoControlChars(hostname, 'hostname')

  const numericPairs = []
  for (const [optKey, ntKey, bounds] of MAIL_NT_NON_NEG_INT_SPECS) {
    const val = opts[optKey]
    if (val !== undefined && val !== null) {
      numericPairs.push([ntKey, assertSafeInt(val, ntKey, bounds)])
    }
  }
  const numericMap = new Map(numericPairs)

  const lines = [
    '# Managed by ops/tool/mail/config.js',
    'enabled: ' + (enabled ? 'true' : 'false'),
    'hostname: ' + hostname,
    'port_li:',
    ...portLi.map((port) => '  - ' + String(port))
  ]

  for (const key of [
    'max_msg_byte',
    'auth_cache_ttl_ms',
    'auth_cache_max_byte',
    'outbound_concurrency'
  ]) {
    if (numericMap.has(key))
      lines.push(key + ': ' + String(numericMap.get(key)))
  }

  if (tlsCertPath && tlsKeyPath) {
    lines.push('tls_cert_path: ' + tlsCertPath)
    lines.push('tls_key_path: ' + tlsKeyPath)
  }
  if (tlsEnabled !== undefined) {
    lines.push('tls_enabled: ' + (tlsEnabled ? 'true' : 'false'))
  }

  for (const key of [
    'mem_budget_byte',
    'max_received_hops',
    'max_internal_forward_hops',
    'loop_dedup_ttl_ms'
  ]) {
    if (numericMap.has(key))
      lines.push(key + ': ' + String(numericMap.get(key)))
  }

  if (strictDmarcTempErr !== undefined) {
    lines.push(
      'strict_dmarc_temp_err: ' + (strictDmarcTempErr ? 'true' : 'false')
    )
  }

  lines.push('srs_secret: ' + srsSecret)

  if (fblLocalParts.length) {
    lines.push('fbl_local_parts:')
    for (const item of fblLocalParts) lines.push('  - ' + item)
  }
  if (trustedFblDomains.length) {
    lines.push('trusted_fbl_domains:')
    for (const item of trustedFblDomains) lines.push('  - ' + item)
  }

  lines.push('bucket_resource_id: ' + String(bucketResourceId))
  if (forwardHttpListen !== undefined) {
    lines.push('forward_http_listen: ' + forwardHttpListen)
  }
  if (forwardHttpTrustProxy !== undefined) {
    lines.push(
      'forward_http_trust_proxy: ' + (forwardHttpTrustProxy ? 'true' : 'false')
    )
  }
  if (publicBaseUrl !== undefined) {
    lines.push('public_base_url: ' + publicBaseUrl)
  }

  return lines.join('\n') + '\n'
}

// Parse and validate an existing mail.nt NestedText document without leaking srs_secret.
export const anydbMailNtValidate = (text) => {
  const entries = parseMailNtMapping(text)
  for (const [primary, alias] of MAIL_NT_ALIAS_PAIRS) {
    if (entries.has(primary) && entries.has(alias)) {
      throw Error(
        'Invalid mail.nt: conflicting fields "' +
          primary +
          '" and "' +
          alias +
          '"'
      )
    }
  }

  const enabled = entries.has('enabled')
    ? parseNtBool(entries.get('enabled'), 'enabled')
    : undefined
  const hostname = entries.has('hostname')
    ? assertCleanString(entries.get('hostname'), 'hostname')
    : undefined

  let portLi
  const portKey = entries.has('port_li')
    ? 'port_li'
    : entries.has('ports')
      ? 'ports'
      : null
  if (portKey) {
    const rawPorts = entries.get(portKey),
      list = Array.isArray(rawPorts) ? rawPorts : [rawPorts]
    if (!list.length) {
      throw Error('Invalid ' + portKey + ': must not be empty')
    }
    portLi = list.map((entry, idx) =>
      parseNtSafeInt(entry, portKey + '[' + idx + ']', { min: 1, max: 65535 })
    )
  }

  for (const [, ntKey, bounds] of MAIL_NT_NON_NEG_INT_SPECS) {
    if (entries.has(ntKey)) {
      parseNtSafeInt(entries.get(ntKey), ntKey, bounds)
    }
  }

  const tlsCertKey = entries.has('tls_cert_path')
      ? 'tls_cert_path'
      : entries.has('tls_cert')
        ? 'tls_cert'
        : null,
    tlsKeyKey = entries.has('tls_key_path')
      ? 'tls_key_path'
      : entries.has('tls_key')
        ? 'tls_key'
        : null,
    tlsEnabled = entries.has('tls_enabled')
      ? parseNtBool(entries.get('tls_enabled'), 'tls_enabled')
      : undefined,
    { cert: tlsCertPath, key: tlsKeyPath } = validateTlsPair(
      tlsCertKey ? entries.get(tlsCertKey) : undefined,
      tlsKeyKey ? entries.get(tlsKeyKey) : undefined,
      tlsEnabled
    )

  if (entries.has('strict_dmarc_temp_err')) {
    parseNtBool(entries.get('strict_dmarc_temp_err'), 'strict_dmarc_temp_err')
  }

  let hasSrsSecret = false
  if (entries.has('srs_secret')) {
    const rawSecret = entries.get('srs_secret')
    if (rawSecret !== '') {
      validateSrsSecretHex(rawSecret)
      hasSrsSecret = true
    }
  }

  for (const listKey of ['fbl_local_parts', 'trusted_fbl_domains']) {
    if (!entries.has(listKey)) continue
    const raw = entries.get(listKey),
      list = Array.isArray(raw)
        ? raw
        : raw
            .split(',')
            .map((item) => item.trim())
            .filter((item) => item.length > 0)
    validateStringList(list, listKey)
  }

  if (!entries.has('bucket_resource_id')) {
    throw Error('Invalid mail.nt: missing non-zero bucket_resource_id')
  }
  const bucketResourceId = assertPositiveU64(
    entries.get('bucket_resource_id'),
    'bucket_resource_id'
  )

  if (entries.has('forward_http_listen')) {
    const rawListen = entries.get('forward_http_listen')
    if (rawListen !== '') validateSocketAddr(rawListen, 'forward_http_listen')
  }
  if (entries.has('forward_http_trust_proxy')) {
    parseNtBool(
      entries.get('forward_http_trust_proxy'),
      'forward_http_trust_proxy'
    )
  }
  if (entries.has('public_base_url')) {
    const rawUrl = entries.get('public_base_url')
    if (rawUrl !== '') validatePublicBaseUrl(rawUrl, 'public_base_url')
  }

  return {
    ok: true,
    enabled: enabled ?? null,
    hostname: hostname ?? null,
    portLi: portLi ?? null,
    hasSrsSecret,
    hasTlsPair: Boolean(tlsCertPath && tlsKeyPath),
    tlsEnabled: tlsEnabled ?? null,
    bucketResourceId,
    fields: Array.from(entries.keys())
  }
}
