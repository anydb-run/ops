import {
  X509Certificate,
  createHash,
  createPrivateKey,
  randomBytes,
  sign as cryptoSign
} from 'node:crypto'
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile
} from 'node:fs/promises'
import { isIPv4, isIPv6 } from 'node:net'
import { join } from 'node:path'
import utf8 from 'lib/crypto/utf8.js'
import { derToPem } from 'lib/acme/b64.js'
import {
  derBitStr,
  derInt,
  derOctet,
  derOid,
  derSeq,
  derSet,
  derTag,
  derUtf8
} from 'lib/acme/derEncode.js'
import { HOST_IPV4, HOST_IPV6, HOST_NAME } from 'lib/host/flat.js'

const DEFAULT_PKI_DIR = '/etc/ops/anydb-pki',
  OID_CN = [0x55, 0x04, 0x03],
  OID_ECDSA_SHA256 = [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02],
  OID_BASIC_CONSTRAINTS = [0x55, 0x1d, 0x13],
  OID_KEY_USAGE = [0x55, 0x1d, 0x0f],
  OID_EXT_KEY_USAGE = [0x55, 0x1d, 0x25],
  OID_SAN = [0x55, 0x1d, 0x11],
  OID_SKI = [0x55, 0x1d, 0x0e],
  OID_AKI = [0x55, 0x1d, 0x23],
  OID_SERVER_AUTH = [0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x01],
  OID_CLIENT_AUTH = [0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x02],
  CA_VALID_DAYS = 3650,
  CA_RENEW_BEFORE_DAYS = 90,
  LEAF_VALID_DAYS = 365,
  LEAF_RENEW_BEFORE_DAYS = 30,
  DAY_MS = 86400 * 1000,
  SKEW_MS = 5 * 60 * 1000,
  SERIAL_BYTES = 16,
  CA_SUBJECT = 'AnyDB Internal Peer CA',
  pad2 = (n) => String(n).padStart(2, '0'),
  derBoolTrue = () => Uint8Array.from([0x01, 0x01, 0xff]),
  derTime = (ms) => {
    const d = new Date(ms),
      year = d.getUTCFullYear(),
      tail =
        pad2(d.getUTCMonth() + 1) +
        pad2(d.getUTCDate()) +
        pad2(d.getUTCHours()) +
        pad2(d.getUTCMinutes()) +
        pad2(d.getUTCSeconds()) +
        'Z'
    if (year >= 1950 && year <= 2049) {
      return derTag(0x17, utf8(String(year).slice(2) + tail))
    }
    return derTag(0x18, utf8(String(year).padStart(4, '0') + tail))
  },
  derSerial = () => {
    const bytes = randomBytes(SERIAL_BYTES)
    bytes[0] = (bytes[0] & 0x7f) | 0x01
    return derInt(bytes)
  },
  subjectSeq = (cn) =>
    derSeq([derSet([derSeq([derOid(OID_CN), derUtf8(cn)])])]),
  spkiKeyId = (spkiBytes) =>
    new Uint8Array(createHash('sha1').update(spkiBytes).digest()),
  ipv4Bytes = (ip) => Uint8Array.from(ip.split('.').map(Number)),
  ipv6Bytes = (ip) => {
    let text = ip
    const zoneIdx = text.indexOf('%')
    if (zoneIdx >= 0) text = text.slice(0, zoneIdx)
    const doubleIdx = text.indexOf('::')
    let left = [],
      right = []
    if (doubleIdx >= 0) {
      const head = text.slice(0, doubleIdx),
        tail = text.slice(doubleIdx + 2)
      left = head ? head.split(':') : []
      right = tail ? tail.split(':') : []
    } else {
      left = text.split(':')
    }
    const expandTail = (parts) => {
        if (!parts.length) return []
        const last = parts[parts.length - 1]
        if (last.includes('.')) {
          const v4 = ipv4Bytes(last),
            hi = ((v4[0] << 8) | v4[1]).toString(16),
            lo = ((v4[2] << 8) | v4[3]).toString(16)
          return [...parts.slice(0, -1), hi, lo]
        }
        return parts
      },
      lWords = expandTail(left),
      rWords = expandTail(right),
      missing = 8 - lWords.length - rWords.length
    if (missing < 0) throw Error('Invalid IPv6 address for SAN: ' + ip)
    const words = [...lWords, ...Array(missing).fill('0'), ...rWords],
      out = new Uint8Array(16)
    words.forEach((word, i) => {
      const val = Number.parseInt(word, 16)
      out[i * 2] = (val >>> 8) & 0xff
      out[i * 2 + 1] = val & 0xff
    })
    return out
  },
  ipToBytes = (raw) => {
    const clean =
      raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw
    if (isIPv4(clean)) return ipv4Bytes(clean)
    if (isIPv6(clean)) return ipv6Bytes(clean)
    throw Error('Invalid IP address for peer certificate SAN: ' + raw)
  },
  sanExtension = (dnsLi, ipLi) => {
    const entries = [
      ...dnsLi.map((dns) => derTag(0x82, utf8(dns))),
      ...ipLi.map((ip) => derTag(0x87, ipToBytes(ip)))
    ]
    return derSeq([derOid(OID_SAN), derOctet(derSeq(entries))])
  },
  certBuild = ({
    subjectCn,
    issuerCn,
    spki,
    caKeyPem,
    extensions,
    notBeforeMs,
    notAfterMs
  }) => {
    const tbs = derSeq([
        derTag(0xa0, derInt(Uint8Array.of(2))),
        derSerial(),
        derSeq([derOid(OID_ECDSA_SHA256)]),
        subjectSeq(issuerCn),
        derSeq([derTime(notBeforeMs), derTime(notAfterMs)]),
        subjectSeq(subjectCn),
        spki,
        derTag(0xa3, derSeq(extensions))
      ]),
      sig = new Uint8Array(
        cryptoSign('sha256', tbs, createPrivateKey(caKeyPem))
      ),
      der = derSeq([tbs, derSeq([derOid(OID_ECDSA_SHA256)]), derBitStr(sig)])
    return derToPem(der, 'CERTIFICATE')
  },
  p256PairGenerate = async () => {
    const pair = await crypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' },
        true,
        ['sign', 'verify']
      ),
      pkcs8 = new Uint8Array(
        await crypto.subtle.exportKey('pkcs8', pair.privateKey)
      ),
      spki = new Uint8Array(
        await crypto.subtle.exportKey('spki', pair.publicKey)
      )
    return [derToPem(pkcs8, 'PRIVATE KEY'), spki]
  },
  caCertIssue = async ({
    commonName = CA_SUBJECT,
    validDays = CA_VALID_DAYS,
    nowMs = Date.now()
  } = {}) => {
    const [keyPem, spki] = await p256PairGenerate(),
      ski = spkiKeyId(spki),
      extensions = [
        derSeq([
          derOid(OID_BASIC_CONSTRAINTS),
          derBoolTrue(),
          derOctet(derSeq([derBoolTrue()]))
        ]),
        derSeq([
          derOid(OID_KEY_USAGE),
          derBoolTrue(),
          derOctet(derBitStr(Uint8Array.of(0x06)))
        ]),
        derSeq([derOid(OID_SKI), derOctet(derOctet(ski))])
      ],
      certPem = certBuild({
        subjectCn: commonName,
        issuerCn: commonName,
        spki,
        caKeyPem: keyPem,
        extensions,
        notBeforeMs: nowMs - SKEW_MS,
        notAfterMs: nowMs + validDays * DAY_MS
      })
    return { certPem, keyPem, commonName, ski }
  },
  leafCertIssue = async ({
    hostName,
    dnsLi,
    ipLi,
    caCertPem,
    caKeyPem,
    validDays = LEAF_VALID_DAYS,
    nowMs = Date.now()
  }) => {
    const caX509 = new X509Certificate(caCertPem),
      caSpki = caX509.publicKey.export({ type: 'spki', format: 'der' }),
      caSki = spkiKeyId(new Uint8Array(caSpki)),
      [keyPem, spki] = await p256PairGenerate(),
      leafSki = spkiKeyId(spki),
      extensions = [
        derSeq([
          derOid(OID_BASIC_CONSTRAINTS),
          derBoolTrue(),
          derOctet(derSeq([]))
        ]),
        derSeq([
          derOid(OID_KEY_USAGE),
          derBoolTrue(),
          derOctet(derBitStr(Uint8Array.of(0xa0)))
        ]),
        derSeq([
          derOid(OID_EXT_KEY_USAGE),
          derOctet(derSeq([derOid(OID_SERVER_AUTH), derOid(OID_CLIENT_AUTH)]))
        ]),
        sanExtension(dnsLi, ipLi),
        derSeq([derOid(OID_SKI), derOctet(derOctet(leafSki))]),
        derSeq([derOid(OID_AKI), derOctet(derSeq([derTag(0x80, caSki)]))])
      ],
      certPem = certBuild({
        subjectCn: hostName,
        issuerCn: CA_SUBJECT,
        spki,
        caKeyPem,
        extensions,
        notBeforeMs: nowMs - SKEW_MS,
        notAfterMs: nowMs + validDays * DAY_MS
      }),
      leafX509 = new X509Certificate(certPem)
    if (!leafX509.verify(caX509.publicKey) || !leafX509.checkIssued(caX509)) {
      throw Error(
        'Generated peer certificate failed CA verification: ' + hostName
      )
    }
    for (const ip of ipLi) {
      if (!leafX509.checkIP(ip)) {
        throw Error('Generated peer certificate missing IP SAN ' + ip)
      }
    }
    for (const dns of dnsLi) {
      if (!leafX509.checkHost(dns)) {
        throw Error('Generated peer certificate missing DNS SAN ' + dns)
      }
    }
    return { certPem, keyPem }
  },
  readRegularFile = async (path) => {
    try {
      const st = await lstat(path)
      if (st.isSymbolicLink()) {
        throw Error('Refusing symlink PKI file: ' + path)
      }
      if (!st.isFile()) {
        throw Error('Refusing non-regular PKI file: ' + path)
      }
      return await readFile(path, 'utf8')
    } catch (err) {
      if (err?.code === 'ENOENT') return null
      throw err
    }
  },
  writeAtomic = async (path, content, mode) => {
    const tmp =
      path + '.' + process.pid + '.' + randomBytes(6).toString('hex') + '.tmp'
    try {
      await writeFile(tmp, content, { encoding: 'utf8', mode, flag: 'wx' })
      await chmod(tmp, mode)
      await rename(tmp, path)
      await chmod(path, mode)
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {})
      throw err
    }
  },
  caPairReusable = (certPem, keyPem, nowMs) => {
    if (!certPem || !keyPem) return false
    try {
      const x509 = new X509Certificate(certPem),
        priv = createPrivateKey(keyPem),
        validTo = Date.parse(x509.validTo),
        validFrom = Date.parse(x509.validFrom)
      return (
        x509.ca &&
        x509.checkPrivateKey(priv) &&
        validFrom <= nowMs &&
        validTo - nowMs > CA_RENEW_BEFORE_DAYS * DAY_MS
      )
    } catch {
      return false
    }
  },
  leafPairReusable = (certPem, keyPem, caCertPem, dnsLi, ipLi, nowMs) => {
    if (!certPem || !keyPem) return false
    try {
      const leaf = new X509Certificate(certPem),
        ca = new X509Certificate(caCertPem),
        priv = createPrivateKey(keyPem),
        validTo = Date.parse(leaf.validTo),
        validFrom = Date.parse(leaf.validFrom)
      if (
        leaf.ca ||
        !leaf.checkPrivateKey(priv) ||
        !leaf.verify(ca.publicKey) ||
        !leaf.checkIssued(ca) ||
        validFrom > nowMs ||
        validTo - nowMs <= LEAF_RENEW_BEFORE_DAYS * DAY_MS
      ) {
        return false
      }
      for (const ip of ipLi) {
        if (!leaf.checkIP(ip)) return false
      }
      for (const dns of dnsLi) {
        if (!leaf.checkHost(dns)) return false
      }
      return true
    } catch {
      return false
    }
  },
  cleanIp = (raw) => {
    const val = String(raw || '').trim()
    return val.startsWith('[') && val.endsWith(']') ? val.slice(1, -1) : val
  }

export const hostSanCollect = (host, net_cfg = {}, opts = {}) => {
    const name = String(host?.[HOST_NAME] ?? '').trim()
    if (!name || /[\r\n\0]/.test(name)) {
      throw Error('Invalid host name for peer certificate: ' + name)
    }
    const ipSet = new Set(),
      addIp = (raw) => {
        const ip = cleanIp(raw)
        if (ip && (isIPv4(ip) || isIPv6(ip))) ipSet.add(ip)
      }
    addIp(host?.[HOST_IPV4])
    addIp(host?.[HOST_IPV6])
    const from_opts = Array.isArray(opts?.extra_ip_li)
      ? opts.extra_ip_li
      : opts?.extra_ip_li?.[name]
    for (const src of [net_cfg?.extra_ip_li?.[name], from_opts]) {
      if (!Array.isArray(src)) continue
      for (const entry of src) {
        addIp(typeof entry === 'string' ? entry : entry?.ip)
      }
    }
    const ipLi = Array.from(ipSet).sort()
    if (!ipLi.length) {
      throw Error('Missing IP addresses for peer certificate: ' + name)
    }
    return {
      hostName: name,
      dnsLi: [name],
      ipLi
    }
  },
  anydbPkiEnsureCluster = async (
    hostLi,
    net_cfg = {},
    {
      pkiDir = process.env.ANYDB_PKI_DIR || DEFAULT_PKI_DIR,
      targetHostLi = hostLi,
      nowMs = Date.now(),
      extra_ip_li
    } = {}
  ) => {
    await mkdir(pkiDir, { recursive: true, mode: 0o700 })
    await chmod(pkiDir, 0o700)
    const caCertPath = join(pkiDir, 'peer-ca.pem'),
      caKeyPath = join(pkiDir, 'peer-ca.key')
    let caCertPem = await readRegularFile(caCertPath),
      caKeyPem = await readRegularFile(caKeyPath),
      caCreated = false
    if (!caPairReusable(caCertPem, caKeyPem, nowMs)) {
      const issued = await caCertIssue({ nowMs })
      caCertPem = issued.certPem
      caKeyPem = issued.keyPem
      caCreated = true
      await writeAtomic(caKeyPath, caKeyPem, 0o600)
      await writeAtomic(caCertPath, caCertPem, 0o644)
    }

    const hosts = new Map()
    for (const host of targetHostLi) {
      const { hostName, dnsLi, ipLi } = hostSanCollect(host, net_cfg, {
          extra_ip_li
        }),
        certPath = join(pkiDir, hostName + '.pem'),
        keyPath = join(pkiDir, hostName + '.key')
      let certPem = await readRegularFile(certPath),
        keyPem = await readRegularFile(keyPath),
        rotated = false
      if (
        caCreated ||
        !leafPairReusable(certPem, keyPem, caCertPem, dnsLi, ipLi, nowMs)
      ) {
        const issued = await leafCertIssue({
          hostName,
          dnsLi,
          ipLi,
          caCertPem,
          caKeyPem,
          nowMs
        })
        certPem = issued.certPem
        keyPem = issued.keyPem
        rotated = true
        await writeAtomic(keyPath, keyPem, 0o600)
        await writeAtomic(certPath, certPem, 0o644)
      }
      hosts.set(hostName, {
        certPem,
        keyPem,
        dnsLi,
        ipLi,
        rotated
      })
    }

    return {
      pkiDir,
      caCertPem,
      caCreated,
      hosts
    }
  }
