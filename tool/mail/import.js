#!/usr/bin/env bun
import { createHash, randomBytes } from 'node:crypto'
import {
  chmod,
  chown,
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile
} from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { SQL } from 'bun'
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import { configLoad } from 'lib/conf.js'
import { domainClean } from 'lib/dns/record.js'
import makeSiteCertConfig from '../lib/site/cert.js'
import loadSites, { SITE_DNS, SITE_ESA, SITE_HOST } from '../lib/site/load.js'
import {
  BUNDLE_NAME_LI,
  SQL_FILE_LI,
  deployApply,
  deployReqLiBuild,
  sqlBundleRead,
  workerBundleBuild
} from '../../../anydb/proto/cert/package/worker/src/deploy.js'

export const MAIL_ZONE = 'anydb.run',
  MAIL_CERT_HOST_LI = [
    'anydb.run',
    '*.anydb.run',
    'mx1.anydb.run',
    'mx2.anydb.run',
    'mx3.anydb.run',
    'smtp.anydb.run'
  ],
  DEFAULT_FORWARD_DEST = 'idever@googlegroups.com',
  DEFAULT_SMTP_ACCOUNT = 'i@anydb.run',
  DEFAULT_CRED_PATH = '/etc/anydb/mail/smtp-cred.nt',
  DEFAULT_QUOTA_GROUP = 'anydb-default',
  DEFAULT_DAILY_SEND_LIMIT = 10000,
  DEFAULT_BURST_PER_MIN = 200,
  DEFAULT_DAILY_FORWARD_LIMIT = 10000,
  CERT_CRON_NAME = 'cert-scan',
  CERT_PUSH_KIND_ANYDB = 3,
  CERT_PUSH_ENDPOINT = 'anydb',
  CERT_PUSH_CRED_REF = 'control-plane'

const CERT_ROOT = join(import.meta.dirname, '../../../anydb/proto/cert'),
  DEFAULT_SQL_DIR = join(CERT_ROOT, 'sql'),
  DEFAULT_WORKER_ENTRY = join(CERT_ROOT, 'package/worker/src/index.js'),
  CRED_FILE_MODE = 0o600,
  CRED_DIR_MODE = 0o750,
  ANYDB_GROUP = 'anydb',
  EMAIL_RE = /^([a-z0-9._+-]+)@([a-z0-9.-]+)$/i,
  etcGroupGidRead = async (
    groupName = ANYDB_GROUP,
    groupFile = '/etc/group'
  ) => {
    try {
      const text = await readFile(groupFile, 'utf8')
      for (const line of text.split(/\r?\n/)) {
        const parts = line.split(':')
        if (parts[0] === groupName && /^\d+$/.test(parts[2] ?? '')) {
          return Number(parts[2])
        }
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err
    }
    return null
  },
  pathExists = async (targetPath) => {
    try {
      await lstat(targetPath)
      return true
    } catch (err) {
      if (err?.code === 'ENOENT') return false
      throw err
    }
  },
  ensureDirGroupPerms = async (
    dir,
    {
      groupName = ANYDB_GROUP,
      groupGid,
      groupFile = '/etc/group',
      chownFn = chown,
      canChown,
      alsoParent = false
    } = {}
  ) => {
    const parent = dirname(dir),
      parentExisted = alsoParent ? await pathExists(parent) : true
    await mkdir(dir, { recursive: true, mode: CRED_DIR_MODE })
    const gid =
        groupGid !== undefined
          ? groupGid
          : await etcGroupGidRead(groupName, groupFile),
      allowChown =
        canChown ??
        (process.geteuid?.() === 0 ||
          (gid !== null && gid === process.getgid?.())),
      targets =
        alsoParent && !parentExisted && parent !== dir ? [parent, dir] : [dir]
    for (const target of targets) {
      await chmod(target, CRED_DIR_MODE)
      if (gid !== null && allowChown) {
        await chownFn(target, -1, gid)
      }
    }
  },
  secretTokenFileRead = async (filePath, flagLabel) => {
    const path = String(filePath ?? '').trim()
    if (!path) return ''
    const st = await lstat(path)
    if (st.isSymbolicLink()) {
      throw Error('Refusing symlink ' + flagLabel + ': ' + path)
    }
    if (!st.isFile()) {
      throw Error('Refusing non-regular ' + flagLabel + ': ' + path)
    }
    if ((st.mode & 0o077) !== 0) {
      throw Error(
        'Refusing insecure permissions on ' + flagLabel + ': expected 0600'
      )
    }
    const token = (await readFile(path, 'utf8')).trim()
    if (!token || /[\r\n\0]/.test(token)) {
      throw Error('Invalid or empty token in ' + flagLabel + ': ' + path)
    }
    return token
  },
  DOMAIN_STATUS_SQL =
    'SELECT bind_mode, recv_verify_state, recv_gate_ok, send_verify_state, send_gate_ok ' +
    'FROM anydb.mail_domain WHERE domain_norm = $1 LIMIT 1',
  sqlstateOf = (err) => {
    for (const val of [err?.errno, err?.code, err?.sqlstate]) {
      if (typeof val === 'string' && /^[0-9A-Z]{5}$/.test(val)) return val
    }
    return ''
  },
  isDomainVerifiedRow = (row) => {
    if (!Array.isArray(row) || row.length < 5) return false
    const bindMode = Number(row[0]),
      recvState = Number(row[1]),
      recvOk = Boolean(row[2]),
      sendState = Number(row[3]),
      sendOk = Boolean(row[4]),
      needRecv = bindMode === 1 || bindMode === 3,
      needSend = bindMode === 2 || bindMode === 3
    if (!needRecv && !needSend) return false
    return (
      (!needRecv || (recvState === 1 && recvOk)) &&
      (!needSend || (sendState === 1 && sendOk))
    )
  },
  cooldownMsFromMessage = (msg) => {
    const m = /(\d+)\s*ms remaining/i.exec(String(msg ?? ''))
    return m ? Number(m[1]) : null
  },
  sanitizeDkimEnsureResponse = (raw, fallbackDomain, fallbackTenantId) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw Error('Invalid DKIM ensure JSON payload')
    }
    if (raw.ok !== true) {
      throw Error(
        'DKIM ensure failed: ' +
          String(raw.error ?? raw.message ?? 'ok !== true')
      )
    }
    if (!Array.isArray(raw.slots)) {
      throw Error('Invalid DKIM ensure payload: missing slots array')
    }
    const slots = raw.slots.map((item, idx) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw Error('Invalid DKIM slot entry at index ' + idx)
      }
      const selector = String(item.selector ?? '').trim(),
        host = String(item.host ?? '').trim(),
        txt = String(item.txt ?? '').trim()
      if (!selector || !txt) {
        throw Error('DKIM slot at index ' + idx + ' is missing selector or txt')
      }
      return {
        slot: Number(item.slot ?? idx),
        selector,
        state: item.state ?? null,
        generation: item.generation ?? null,
        host,
        txt
      }
    })
    return {
      ok: true,
      domain: cleanMailHost(raw.domain ?? fallbackDomain),
      tenant_id: raw.tenant_id ?? fallbackTenantId,
      domain_id: raw.domain_id ?? null,
      created: Boolean(raw.created),
      slots
    }
  },
  assertDkimOutTarget = async (outPath) => {
    let st
    try {
      st = await lstat(outPath)
    } catch (err) {
      if (err?.code === 'ENOENT') return null
      throw err
    }
    if (st.isSymbolicLink()) {
      throw Error('Refusing symlink DKIM output path: ' + outPath)
    }
    if (!st.isFile()) {
      throw Error('Refusing non-regular DKIM output path: ' + outPath)
    }
    return st
  },
  writeDkimOutFile = async (outPath, payload) => {
    await assertDkimOutTarget(outPath)
    const dir = dirname(outPath),
      body = JSON.stringify(payload, null, 2) + '\n',
      tmpPath = join(
        dir,
        '.dkim-out.' +
          process.pid +
          '.' +
          randomBytes(6).toString('hex') +
          '.tmp'
      )
    await mkdir(dir, { recursive: true, mode: CRED_DIR_MODE })
    try {
      await writeFile(tmpPath, body, {
        encoding: 'utf8',
        mode: CRED_FILE_MODE,
        flag: 'wx'
      })
      await chmod(tmpPath, CRED_FILE_MODE)
      await rename(tmpPath, outPath)
      await chmod(outPath, CRED_FILE_MODE)
    } catch (writeErr) {
      await rm(tmpPath, { force: true }).catch(() => {})
      throw writeErr
    }
    const finalStat = await stat(outPath)
    if ((finalStat.mode & 0o777) !== CRED_FILE_MODE) {
      throw Error('Failed to enforce 0600 mode on DKIM output file')
    }
  },
  ensureMailDkimSlots = async (
    client,
    domain,
    includeWarmup = false,
    tenantId = 1
  ) => {
    const cleanDomain = cleanMailHost(domain),
      warmup = Boolean(includeWarmup),
      rows = await client.query(
        warmup
          ? 'SELECT anydb.mail_dkim_ensure($1, $2)'
          : 'SELECT anydb.mail_dkim_ensure($1)',
        warmup ? [cleanDomain, true] : [cleanDomain]
      ),
      row = rows?.[0],
      cell = Array.isArray(row) ? row[0] : row
    let parsed = cell
    if (typeof cell === 'string') {
      try {
        parsed = JSON.parse(cell)
      } catch {
        throw Error('Invalid JSON from anydb.mail_dkim_ensure')
      }
    }
    return sanitizeDkimEnsureResponse(parsed, cleanDomain, tenantId)
  },
  DEFAULT_ACME_CONF = {
    directory: 'https://acme-v02.api.letsencrypt.org/directory'
  },
  cleanMailHost = (raw) => {
    const trimmed = String(raw ?? '')
      .trim()
      .toLowerCase()
      .replace(/\.+$/, '')
    if (!trimmed) throw Error('Domain must not be empty')
    if (trimmed.startsWith('*.')) {
      const base = domainClean(trimmed.slice(2))
      if (!base) throw Error('Invalid wildcard domain: ' + raw)
      return '*.' + base
    }
    const clean = domainClean(trimmed)
    if (!clean) throw Error('Invalid domain: ' + raw)
    return clean
  },
  parseEmail = (raw, label) => {
    const text = String(raw ?? '').trim()
    if (!text || /[\r\n\0]/.test(text)) {
      throw Error('Invalid ' + label + ': control characters not allowed')
    }
    const match = EMAIL_RE.exec(text)
    if (!match) throw Error('Invalid ' + label + ': ' + text)
    const local = match[1].toLowerCase(),
      domain = domainClean(match[2])
    if (!local || !domain) throw Error('Invalid ' + label + ': ' + text)
    return [local, domain, local + '@' + domain]
  },
  inferProviderFromPath = (path, fallback) => {
    const raw = String(path ?? '').toLowerCase()
    if (raw.includes('cloud/huawei/')) return ['huawei', 'dns']
    if (raw.includes('cloud/aliyun/')) return ['aliyun', fallback[1]]
    if (raw.includes('cloud/tencent/')) return ['tencent', fallback[1]]
    return fallback
  },
  normalizeCertAccount = (entry, fallback) => {
    const [rawAccount, keys] = entry ?? []
    if (!Array.isArray(keys) || !keys[0] || !keys[1]) {
      throw Error('Missing certificate account credentials')
    }
    if (Array.isArray(rawAccount) && rawAccount.length >= 3) {
      const cloud = String(rawAccount[0] ?? '')
          .trim()
          .toLowerCase(),
        service = String(rawAccount[1] ?? '')
          .trim()
          .toLowerCase(),
        owner = String(rawAccount[2] ?? '').trim()
      if (!cloud || !service || !owner) {
        throw Error('Invalid certificate account identity')
      }
      return [cloud, service, owner, [String(keys[0]), String(keys[1])]]
    }
    const owner = String(rawAccount ?? '').trim()
    if (!owner) throw Error('Invalid certificate account owner')
    return [fallback[0], fallback[1], owner, [String(keys[0]), String(keys[1])]]
  },
  certHostsForZone = (zone) => [
    zone,
    '*.' + zone,
    'mx1.' + zone,
    'mx2.' + zone,
    'mx3.' + zone,
    'smtp.' + zone
  ],
  credNtFormat = (account, host, password) =>
    [
      '# Managed by ops/tool/mail/import.js',
      'account: ' + account,
      'smtp_host: ' + host,
      'port_smtps: 465',
      'port_submission: 587',
      'password: ' + password,
      ''
    ].join('\n'),
  credNtCredParse = (raw) => {
    const out = {}
    for (const line of String(raw ?? '').split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const idx = trimmed.indexOf(':')
      if (idx <= 0) continue
      const key = trimmed.slice(0, idx).trim(),
        val = trimmed.slice(idx + 1).trim()
      if (/[\r\n\0]/.test(val)) {
        throw Error('Invalid ' + key + ' entry in SMTP credential file')
      }
      if (
        (key === 'account' || key === 'smtp_host' || key === 'password') &&
        key in out
      ) {
        throw Error(
          'Duplicate ' + key + ' entry in existing SMTP credential file'
        )
      }
      out[key] = val
    }
    if (!out.password) {
      throw Error('Missing password entry in existing SMTP credential file')
    }
    if (!out.account) {
      throw Error('Missing account entry in existing SMTP credential file')
    }
    if (!out.smtp_host) {
      throw Error('Missing smtp_host entry in existing SMTP credential file')
    }
    return out
  },
  defaultPgExec = (dsn) => {
    const db = new SQL(dsn)
    return {
      query: (text, params = []) =>
        params.length
          ? db.unsafe(text, params).values()
          : db.unsafe(text).values(),
      execScript: async (script) => {
        await db.unsafe(script)
      },
      close: () => db.close()
    }
  }

export const maskCertAccount = (identity) => {
    const [cloud, service, owner] = Array.isArray(identity)
        ? identity
        : ['', '', identity],
      normCloud = String(cloud ?? '')
        .trim()
        .toLowerCase(),
      normService = String(service ?? '')
        .trim()
        .toLowerCase(),
      normOwner = String(owner ?? '')
        .trim()
        .toLowerCase(),
      prefix = [normCloud, normService].filter(Boolean).join('/') || 'unknown',
      hash8 = createHash('sha256')
        .update(prefix + '/' + normOwner)
        .digest('hex')
        .slice(0, 8)
    return prefix + '#' + hash8
  },
  ensureSmtpCredFile = async (
    credPath = DEFAULT_CRED_PATH,
    {
      account = DEFAULT_SMTP_ACCOUNT,
      host,
      dryRun = false,
      groupGid,
      groupFile,
      chownFn,
      canChown
    } = {}
  ) => {
    const [, domain, fullAccount] = parseEmail(account, 'smtp account'),
      smtpHost = cleanMailHost(host ?? 'smtp.' + domain),
      dir = dirname(credPath),
      alsoParent =
        basename(dir) === 'mail' && basename(dirname(dir)) === 'anydb'
    let st
    try {
      st = await lstat(credPath)
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err
      if (dryRun) {
        return {
          action: 'create',
          created: true,
          path: credPath,
          mode: '0600',
          account: fullAccount,
          host: smtpHost,
          password: null
        }
      }
      const password = randomBytes(24).toString('base64url'),
        body = credNtFormat(fullAccount, smtpHost, password),
        tmpPath = join(
          dir,
          '.smtp-cred.' +
            process.pid +
            '.' +
            randomBytes(6).toString('hex') +
            '.tmp'
        )
      await ensureDirGroupPerms(dir, {
        groupGid,
        groupFile,
        chownFn,
        canChown,
        alsoParent
      })
      try {
        await writeFile(tmpPath, body, {
          encoding: 'utf8',
          mode: CRED_FILE_MODE,
          flag: 'wx'
        })
        await chmod(tmpPath, CRED_FILE_MODE)
        await rename(tmpPath, credPath)
        await chmod(credPath, CRED_FILE_MODE)
      } catch (writeErr) {
        await rm(tmpPath, { force: true }).catch(() => {})
        throw writeErr
      }
      const finalStat = await stat(credPath)
      if ((finalStat.mode & 0o777) !== CRED_FILE_MODE) {
        throw Error('Failed to enforce 0600 mode on SMTP credential file')
      }
      return {
        action: 'create',
        created: true,
        path: credPath,
        mode: '0600',
        account: fullAccount,
        host: smtpHost,
        password
      }
    }

    if (st.isSymbolicLink()) {
      throw Error('Refusing symlink SMTP credential path: ' + credPath)
    }
    if (!st.isFile()) {
      throw Error('Refusing non-regular SMTP credential path: ' + credPath)
    }
    if (!dryRun) {
      await ensureDirGroupPerms(dir, {
        groupGid,
        groupFile,
        chownFn,
        canChown,
        alsoParent: false
      })
    }
    const existingText = await readFile(credPath, 'utf8'),
      existingCred = credNtCredParse(existingText),
      [, , existingAccount] = parseEmail(
        existingCred.account,
        'smtp account in credential file'
      ),
      existingHost = cleanMailHost(existingCred.smtp_host)
    if (existingAccount !== fullAccount) {
      throw Error(
        'Existing SMTP credential file account (' +
          existingAccount +
          ') does not match ' +
          fullAccount
      )
    }
    if (existingHost !== smtpHost) {
      throw Error(
        'Existing SMTP credential file smtp_host (' +
          existingHost +
          ') does not match ' +
          smtpHost
      )
    }
    const password = existingCred.password,
      permBits = st.mode & 0o777
    if (!dryRun && permBits !== CRED_FILE_MODE) {
      await chmod(credPath, CRED_FILE_MODE)
    }
    return {
      action: 'reuse',
      created: false,
      path: credPath,
      mode: '0600',
      previousMode: '0' + permBits.toString(8).padStart(3, '0'),
      account: fullAccount,
      host: smtpHost,
      password
    }
  },
  buildCertImportPayload = async ({
    zone = MAIL_ZONE,
    sites,
    sitesLoad = loadSites,
    siteCertBuild = makeSiteCertConfig,
    configRead = configLoad
  } = {}) => {
    const cleanZone = cleanMailHost(zone),
      siteLi = sites ?? (await sitesLoad()),
      [rawAccounts, rawDomains] = await siteCertBuild(siteLi, configRead),
      zoneSite = siteLi.find(
        (site) => cleanMailHost(site[SITE_HOST]) === cleanZone
      )
    if (!zoneSite) {
      throw Error('Missing site configuration for zone: ' + cleanZone)
    }

    const fallbackByIdx = new Map()
    for (const site of siteLi) {
      const domain = cleanMailHost(site[SITE_HOST]),
        domEntry = rawDomains.find(([d]) => cleanMailHost(d) === domain)
      if (!domEntry) continue
      const [, dnsIdx, esaIdx] = domEntry
      if (!fallbackByIdx.has(dnsIdx)) {
        fallbackByIdx.set(
          dnsIdx,
          inferProviderFromPath(site[SITE_DNS], ['huawei', 'dns'])
        )
      }
      if (esaIdx != null && !fallbackByIdx.has(esaIdx)) {
        fallbackByIdx.set(
          esaIdx,
          inferProviderFromPath(site[SITE_ESA], ['aliyun', 'esa'])
        )
      }
    }

    const accountsWithKeys = rawAccounts.map((entry, idx) =>
        normalizeCertAccount(entry, fallbackByIdx.get(idx) ?? ['huawei', 'dns'])
      ),
      identities = accountsWithKeys.map(([cloud, service, owner]) => [
        cloud,
        service,
        owner
      ]),
      zoneDomEntry = rawDomains.find(([d]) => cleanMailHost(d) === cleanZone)
    if (!zoneDomEntry) {
      throw Error('Missing certificate DNS binding for zone: ' + cleanZone)
    }
    const zoneDnsIdx = zoneDomEntry[1],
      siteMap = new Map(),
      mailHosts = certHostsForZone(cleanZone)

    for (const [domain, dnsIdx, esaIdx] of rawDomains) {
      const clean = cleanMailHost(domain),
        cdnLi = esaIdx != null ? [esaIdx] : []
      siteMap.set(clean, [clean, dnsIdx, cdnLi])
    }
    for (const host of mailHosts) {
      const existing = siteMap.get(host)
      if (!existing) siteMap.set(host, [host, zoneDnsIdx, []])
    }

    const certSites = [...siteMap.values()],
      certSitesOneBased = certSites.map(([domain, dnsIdx, cdnLi]) => [
        domain,
        dnsIdx + 1,
        cdnLi.map((idx) => idx + 1)
      ]),
      saasEntries = []

    return {
      zone: cleanZone,
      mailHosts,
      accountsWithKeys,
      identities,
      certSites,
      certSitesOneBased,
      saas: saasEntries,
      buildCertConfigJson: () =>
        JSON.stringify([
          accountsWithKeys,
          certSites,
          saasEntries,
          DEFAULT_ACME_CONF
        ])
    }
  },
  buildMailControlSteps = ({
    zone = MAIL_ZONE,
    forwardTo = DEFAULT_FORWARD_DEST,
    account = DEFAULT_SMTP_ACCOUNT,
    quotaGroup = DEFAULT_QUOTA_GROUP,
    dailySendLimit = DEFAULT_DAILY_SEND_LIMIT,
    burstPerMin = DEFAULT_BURST_PER_MIN,
    dailyForwardLimit = DEFAULT_DAILY_FORWARD_LIMIT,
    password = null
  } = {}) => {
    const cleanZone = cleanMailHost(zone),
      [, , forwardNorm] = parseEmail(forwardTo, 'forward destination'),
      [localPart, accountDomain] = parseEmail(account, 'smtp account')
    if (accountDomain !== cleanZone) {
      throw Error(
        'SMTP account domain (' +
          accountDomain +
          ') must match zone (' +
          cleanZone +
          ')'
      )
    }
    const groupName = String(quotaGroup ?? '').trim()
    if (!groupName) throw Error('Quota group must not be empty')
    for (const [label, num] of [
      ['dailySendLimit', dailySendLimit],
      ['burstPerMin', burstPerMin],
      ['dailyForwardLimit', dailyForwardLimit]
    ]) {
      if (!Number.isSafeInteger(num) || num < 1) {
        throw Error('Invalid ' + label + ': ' + String(num))
      }
    }

    return [
      {
        name: 'enable_service',
        sql: 'SELECT anydb.mail_enable()',
        params: [],
        redactedParams: []
      },
      {
        name: 'bind_domain',
        sql: 'SELECT anydb.mail_domain_bind($1, $2, $3)',
        params: [cleanZone, 'both', groupName],
        redactedParams: [cleanZone, 'both', groupName]
      },
      {
        name: 'upsert_quota_group',
        sql: 'SELECT anydb.mail_quota_group_set($1, $2, $3, $4)',
        params: [groupName, dailySendLimit, burstPerMin, dailyForwardLimit],
        redactedParams: [
          groupName,
          dailySendLimit,
          burstPerMin,
          dailyForwardLimit
        ]
      },
      {
        name: 'add_forward_dest',
        sql: 'SELECT anydb.mail_forward_dest_set($1, pre_verified => $2)',
        params: [forwardNorm, true],
        redactedParams: [forwardNorm, true]
      },
      {
        name: 'set_route_exact',
        sql: 'SELECT anydb.mail_route_set($1, $2, $3, $4, $5, $6)',
        params: [cleanZone, 10, 'exact', localPart, 'forward', forwardNorm],
        redactedParams: [
          cleanZone,
          10,
          'exact',
          localPart,
          'forward',
          forwardNorm
        ]
      },
      {
        name: 'set_route_catch_all',
        sql: 'SELECT anydb.mail_route_set($1, $2, $3, $4, $5, $6)',
        params: [cleanZone, 999, 'catch_all', '*', 'forward', forwardNorm],
        redactedParams: [
          cleanZone,
          999,
          'catch_all',
          '*',
          'forward',
          forwardNorm
        ]
      },
      {
        name: 'verify_domain',
        sql: 'SELECT anydb.mail_domain_verify($1)',
        params: [cleanZone],
        redactedParams: [cleanZone]
      },
      {
        name: 'upsert_smtp_account',
        sql: 'SELECT anydb.mail_account_set($1, $2, $3, $4, $5, $6)',
        params: [cleanZone, localPart, password, true, false, true],
        redactedParams: [cleanZone, localPart, '<redacted>', true, false, true]
      }
    ]
  },
  mailImportRun = async (opts = {}, deps = {}) => {
    const dryRun = Boolean(opts.dryRun),
      zone = cleanMailHost(opts.zone ?? MAIL_ZONE),
      forwardTo = String(opts.forwardTo ?? DEFAULT_FORWARD_DEST).trim(),
      account = String(opts.account ?? DEFAULT_SMTP_ACCOUNT).trim(),
      credFile = String(opts.credFile ?? DEFAULT_CRED_PATH).trim(),
      quotaGroup = String(opts.quotaGroup ?? DEFAULT_QUOTA_GROUP).trim(),
      dailySendLimit = Number(opts.dailySendLimit ?? DEFAULT_DAILY_SEND_LIMIT),
      burstPerMin = Number(opts.burstPerMin ?? DEFAULT_BURST_PER_MIN),
      dailyForwardLimit = Number(
        opts.dailyForwardLimit ?? DEFAULT_DAILY_FORWARD_LIMIT
      ),
      pgDsn = String(opts.pgDsn ?? '').trim(),
      adminUrl = String(opts.adminUrl ?? '').trim(),
      apiTokenFile = String(opts.apiTokenFile ?? '').trim(),
      apiToken =
        String(opts.apiToken ?? '').trim() ||
        (apiTokenFile
          ? await secretTokenFileRead(apiTokenFile, '--api-token-file')
          : ''),
      dkimOut = String(opts.dkimOut ?? '').trim(),
      includeWarmup = Boolean(opts.includeWarmup),
      alertUrl = String(opts.alertUrl ?? '').trim(),
      tenantId = opts.tenantId === undefined ? 1 : Number(opts.tenantId),
      dbName = String(opts.dbName ?? 'anydb').trim(),
      opsBinding = String(opts.opsBinding ?? 'OPS').trim(),
      skipCertSql = Boolean(opts.skipCertSql),
      skipWorkerDeploy = Boolean(opts.skipWorkerDeploy),
      sqlDir = String(opts.sqlDir ?? DEFAULT_SQL_DIR),
      workerEntry = String(opts.workerEntry ?? DEFAULT_WORKER_ENTRY),
      certSqlFiles = deps.sqlFileLi ?? SQL_FILE_LI
    if (!Number.isSafeInteger(tenantId) || tenantId < 1) {
      throw Error('Invalid tenantId: expected positive safe integer')
    }
    const [, accountDomain] = parseEmail(account, 'smtp account')
    if (accountDomain !== zone) {
      throw Error(
        'SMTP account domain (' +
          accountDomain +
          ') must match zone (' +
          zone +
          ')'
      )
    }
    if (dkimOut) {
      await assertDkimOutTarget(dkimOut)
    }
    if (!skipWorkerDeploy && adminUrl) {
      const missing = []
      if (!apiToken) missing.push('--api-token (or ANYDB_API_TOKEN)')
      if (!alertUrl) missing.push('--alert-url (or ALERT_WEBHOOK_URL)')
      if (missing.length) {
        throw Error(
          'Missing required worker deploy option(s) when --admin-url is set: ' +
            missing.join(', ')
        )
      }
    }
    const certPayload = await buildCertImportPayload({
        zone,
        sites: opts.sites,
        sitesLoad: deps.sitesLoad,
        siteCertBuild: deps.siteCertBuild,
        configRead: deps.configRead
      }),
      cred = await ensureSmtpCredFile(credFile, {
        account,
        host: 'smtp.' + zone,
        dryRun,
        groupGid: deps.groupGid,
        groupFile: deps.groupFile,
        chownFn: deps.chownFn,
        canChown: deps.canChown
      }),
      mailSteps = buildMailControlSteps({
        zone,
        forwardTo,
        account: cred.account,
        quotaGroup,
        dailySendLimit,
        burstPerMin,
        dailyForwardLimit,
        password: cred.password
      }),
      readSql = deps.sqlBundleRead ?? sqlBundleRead,
      certSqlLi = skipCertSql ? [] : await readSql(sqlDir, certSqlFiles),
      workerBuilder = deps.workerBundleBuild ?? workerBundleBuild,
      reqBuilder = deps.deployReqLiBuild ?? deployReqLiBuild,
      deployer = deps.deployApply ?? deployApply,
      workerDeployEnabled = Boolean(
        !skipWorkerDeploy && adminUrl && apiToken && alertUrl
      )

    let workerReqLi = []
    if (workerDeployEnabled || opts.buildWorkerPreview) {
      const [, codeByteLen, dataB64] = await workerBuilder(workerEntry)
      workerReqLi = reqBuilder(
        tenantId,
        dbName,
        opsBinding,
        codeByteLen,
        dataB64,
        certPayload.buildCertConfigJson(),
        alertUrl || 'https://alert.invalid/webhook',
        BUNDLE_NAME_LI
      )
    }

    const domainSyncSql =
        'SELECT * FROM cert.domain_sync($1::jsonb, $2::jsonb)',
      domainSyncParams = [
        JSON.stringify(certPayload.identities),
        JSON.stringify(certPayload.certSitesOneBased)
      ],
      pushTargetSql =
        'INSERT INTO cert.push_target (domain_id, kind, endpoint, cred_ref, active) ' +
        'SELECT d.id, $1, $2, $3, TRUE FROM cert.domain d ' +
        'WHERE d.domain = ANY($4::text[]) AND d.active ' +
        'ON CONFLICT (domain_id, kind, endpoint) ' +
        'DO UPDATE SET active = TRUE, cred_ref = EXCLUDED.cred_ref',
      pushTargetParams = [
        CERT_PUSH_KIND_ANYDB,
        CERT_PUSH_ENDPOINT,
        CERT_PUSH_CRED_REF,
        certPayload.mailHosts
      ]

    let verifyDomain = {
        domain: zone,
        status: dryRun ? 'planned' : 'pending',
        skipped: false,
        cooldownMs: null,
        detail: ''
      },
      dkim = {
        status: dryRun ? 'planned' : 'pending',
        domain: zone,
        created: null,
        outPath: dkimOut || null,
        slots: []
      }

    if (!dryRun) {
      if (!deps.sqlClient && !pgDsn) {
        throw Error('Missing pgDsn (pass --pg-dsn or ANYDB_PG_DSN)')
      }
      const client = deps.sqlClient ?? (deps.pgOpen ?? defaultPgExec)(pgDsn),
        ownClient = !deps.sqlClient
      try {
        if (certSqlLi.length) {
          const combined = certSqlLi.map(([, text]) => text).join('\n')
          await client.execScript(combined)
        }
        await client.query(domainSyncSql, domainSyncParams)
        await client.query(pushTargetSql, pushTargetParams)
        for (const step of mailSteps) {
          if (step.name === 'verify_domain') {
            const statusRows = await client.query(DOMAIN_STATUS_SQL, [zone])
            if (statusRows?.length && isDomainVerifiedRow(statusRows[0])) {
              verifyDomain = {
                domain: zone,
                status: 'already_verified',
                skipped: true,
                cooldownMs: null,
                detail: 'domain already verified'
              }
              continue
            }
            try {
              await client.query(step.sql, step.params)
              const afterRows = await client.query(DOMAIN_STATUS_SQL, [zone])
              verifyDomain = {
                domain: zone,
                status:
                  afterRows?.length && isDomainVerifiedRow(afterRows[0])
                    ? 'verified'
                    : 'pending',
                skipped: false,
                cooldownMs: null,
                detail: ''
              }
            } catch (err) {
              if (sqlstateOf(err) === '54000') {
                const detail = String(err?.message ?? err)
                verifyDomain = {
                  domain: zone,
                  status: 'cooldown',
                  skipped: true,
                  sqlstate: '54000',
                  cooldownMs: cooldownMsFromMessage(detail),
                  detail
                }
                continue
              }
              throw err
            }
            continue
          }
          if (step.name === 'upsert_smtp_account' && deps.accountApply) {
            await deps.accountApply({
              zone,
              account: cred.account,
              password: cred.password,
              sendEnabled: true,
              recvEnabled: false,
              enabled: true
            })
            continue
          }
          await client.query(step.sql, step.params)
          if (step.name === 'bind_domain') {
            const ensureRes = await ensureMailDkimSlots(
              client,
              zone,
              includeWarmup,
              tenantId
            )
            if (dkimOut) {
              await writeDkimOutFile(dkimOut, ensureRes)
            }
            dkim = {
              status: 'ensured',
              domain: ensureRes.domain,
              created: ensureRes.created,
              outPath: dkimOut || null,
              slots: ensureRes.slots
            }
          }
        }
      } finally {
        if (ownClient && client.close) await client.close()
      }

      if (workerDeployEnabled) {
        await deployer(
          certSqlLi,
          workerReqLi,
          true,
          pgDsn,
          adminUrl,
          apiToken,
          undefined,
          deps.deployPost
        )
      }
    }

    return {
      dryRun,
      zone,
      account: cred.account,
      smtpHost: cred.host,
      forwardTo,
      quotaGroup,
      verifyDomain,
      dkim,
      credFile: {
        action: cred.action,
        created: cred.created,
        path: cred.path,
        mode: cred.mode
      },
      cert: {
        accounts: certPayload.identities,
        hosts: certPayload.mailHosts,
        totalSites: certPayload.certSites.length,
        cronName: CERT_CRON_NAME,
        pushKind: CERT_PUSH_KIND_ANYDB,
        pushEndpoint: CERT_PUSH_ENDPOINT,
        sqlFiles: certSqlLi.map(([name]) => name),
        workerBundles: workerDeployEnabled
          ? BUNDLE_NAME_LI
          : workerReqLi.map((req) => req.manifest.name)
      },
      mailSteps: mailSteps.map(({ name, sql, redactedParams }) => ({
        name,
        sql,
        params: redactedParams
      }))
    }
  },
  formatImportSummary = (summary) => {
    const lines = [
      'mode: ' + (summary.dryRun ? 'dry-run' : 'live'),
      'zone: ' + summary.zone,
      'smtp_account: ' +
        summary.account +
        ' (send_enabled=true, recv_enabled=false, enabled=true)',
      'smtp_host: ' + summary.smtpHost,
      'forward_to: ' + summary.forwardTo,
      'quota_group: ' + summary.quotaGroup,
      'cred_file: ' +
        summary.credFile.path +
        ' action=' +
        summary.credFile.action +
        ' mode=' +
        summary.credFile.mode,
      'cert_accounts: ' +
        (summary.cert.accounts.map(maskCertAccount).join(', ') || '(none)'),
      'cert_hosts: ' + summary.cert.hosts.join(', '),
      'cert_cron: ' + summary.cert.cronName,
      'cert_push: kind=' +
        summary.cert.pushKind +
        ' endpoint=' +
        summary.cert.pushEndpoint,
      'cert_sql_files: ' + (summary.cert.sqlFiles.join(', ') || '(skipped)'),
      'cert_worker_bundles: ' +
        (summary.cert.workerBundles.join(', ') || '(skipped)')
    ]
    if (summary.verifyDomain) {
      const vd = summary.verifyDomain,
        extra = vd.detail ? ' (' + vd.detail + ')' : ''
      lines.push('verify_domain: ' + vd.status + extra)
    }
    if (summary.dkim) {
      const outInfo = summary.dkim.outPath
          ? ' out=' + summary.dkim.outPath
          : '',
        createdInfo =
          summary.dkim.created === null
            ? ''
            : ' created=' + String(summary.dkim.created)
      lines.push(
        'dkim_ensure: ' +
          summary.dkim.status +
          createdInfo +
          ' slots=' +
          summary.dkim.slots.length +
          outInfo
      )
      for (const slot of summary.dkim.slots) {
        lines.push(
          'dkim_slot: ' +
            slot.selector +
            ' host=' +
            slot.host +
            ' txt=' +
            slot.txt
        )
      }
    }
    for (const step of summary.mailSteps) {
      lines.push('mail_step: ' + step.name + ' ' + JSON.stringify(step.params))
    }
    return lines.join('\n')
  },
  parseImportArgs = (argv, env = process.env, warnFn = console.warn) => {
    const cliFlagProvided = (flag) =>
      argv.some((item) => item === flag || String(item).startsWith(flag + '='))
    if (cliFlagProvided('--api-token')) {
      warnFn(
        'Warning: --api-token via CLI args exposes secrets in process listings; prefer ANYDB_API_TOKEN or --api-token-file (0600)'
      )
    }
    const parsed = yargs(argv)
      .scriptName('mail-import')
      .option('dry-run', {
        type: 'boolean',
        default: false,
        describe: 'Plan and validate without mutating DB or credential files'
      })
      .option('zone', {
        type: 'string',
        default: MAIL_ZONE,
        describe: 'Mail DNS zone to import'
      })
      .option('forward-to', {
        type: 'string',
        default: DEFAULT_FORWARD_DEST,
        describe: 'Pre-verified forward destination email'
      })
      .option('account', {
        type: 'string',
        default: DEFAULT_SMTP_ACCOUNT,
        describe: 'Outbound-only SMTP account email'
      })
      .option('cred-file', {
        type: 'string',
        default: DEFAULT_CRED_PATH,
        describe: 'Path to 0600 SMTP NestedText credential file'
      })
      .option('quota-group', {
        type: 'string',
        default: DEFAULT_QUOTA_GROUP,
        describe: 'Quota group bound to the mail domain'
      })
      .option('pg-dsn', {
        type: 'string',
        default: String(env.ANYDB_PG_DSN ?? env.PG_DSN ?? ''),
        describe: 'PostgreSQL DSN for AnyDB control plane'
      })
      .option('admin-url', {
        type: 'string',
        default: String(env.ANYDB_ADMIN_URL ?? ''),
        describe: 'AnyDB admin endpoint URL for cert worker deployment'
      })
      .option('api-token', {
        type: 'string',
        default: String(env.ANYDB_API_TOKEN ?? ''),
        describe:
          'Deprecated CLI bearer token; prefer ANYDB_API_TOKEN or --api-token-file'
      })
      .option('api-token-file', {
        type: 'string',
        default: String(env.ANYDB_API_TOKEN_FILE ?? ''),
        describe: 'Path to 0600 file containing AnyDB API bearer token'
      })
      .option('dkim-out', {
        type: 'string',
        default: '',
        describe: 'Optional path to write sanitized 0600 DKIM public slots JSON'
      })
      .option('include-warmup', {
        type: 'boolean',
        default: false,
        describe: 'Include DKIM warmup slot when calling anydb.mail_dkim_ensure'
      })
      .option('alert-url', {
        type: 'string',
        default: String(env.ALERT_WEBHOOK_URL ?? ''),
        describe: 'Alert webhook URL for cert worker bundle'
      })
      .option('tenant-id', {
        type: 'number',
        default: Number(env.ANYDB_TENANT_ID ?? 1),
        describe: 'Target AnyDB tenant ID'
      })
      .option('db-name', {
        type: 'string',
        default: String(env.ANYDB_DB_NAME ?? 'anydb'),
        describe: 'Target AnyDB database name'
      })
      .option('ops-binding', {
        type: 'string',
        default: String(env.ANYDB_OPS_BINDING ?? 'OPS'),
        describe: 'Worker database binding name'
      })
      .option('daily-send-limit', {
        type: 'number',
        default: DEFAULT_DAILY_SEND_LIMIT,
        describe: 'Daily outbound send limit for quota group'
      })
      .option('burst-per-min', {
        type: 'number',
        default: DEFAULT_BURST_PER_MIN,
        describe: 'Per-minute outbound burst limit for quota group'
      })
      .option('daily-forward-limit', {
        type: 'number',
        default: DEFAULT_DAILY_FORWARD_LIMIT,
        describe: 'Daily inbound forward limit for quota group'
      })
      .option('skip-cert-sql', {
        type: 'boolean',
        default: false,
        describe: 'Skip applying cert DDL files'
      })
      .option('skip-worker-deploy', {
        type: 'boolean',
        default: false,
        describe: 'Skip deploying @anydb/cert worker bundles'
      })
      .strict()
      .help()
      .parseSync()
    if (!Number.isSafeInteger(parsed.tenantId) || parsed.tenantId < 1) {
      throw Error(
        'Invalid --tenant-id / ANYDB_TENANT_ID: expected positive safe integer'
      )
    }
    return parsed
  }

if (import.meta.main) {
  try {
    const argv = parseImportArgs(hideBin(process.argv)),
      summary = await mailImportRun({
        dryRun: argv.dryRun,
        zone: argv.zone,
        forwardTo: argv.forwardTo,
        account: argv.account,
        credFile: argv.credFile,
        quotaGroup: argv.quotaGroup,
        pgDsn: argv.pgDsn,
        adminUrl: argv.adminUrl,
        apiToken: argv.apiToken,
        apiTokenFile: argv.apiTokenFile,
        dkimOut: argv.dkimOut,
        includeWarmup: argv.includeWarmup,
        alertUrl: argv.alertUrl,
        tenantId: argv.tenantId,
        dbName: argv.dbName,
        opsBinding: argv.opsBinding,
        dailySendLimit: argv.dailySendLimit,
        burstPerMin: argv.burstPerMin,
        dailyForwardLimit: argv.dailyForwardLimit,
        skipCertSql: argv.skipCertSql,
        skipWorkerDeploy: argv.skipWorkerDeploy
      })
    console.log(formatImportSummary(summary))
  } catch (err) {
    console.error(err?.message ?? String(err))
    process.exitCode = 1
  }
}
