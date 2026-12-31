#!/usr/bin/env bun
import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import {
  DEFAULT_MAIL_PORT_LI,
  DEFAULT_MAIL_SECRET_DIR,
  SRS_SECRET_FILE,
  anydbMailNtBuild,
  anydbMailNtValidate,
  assertCleanString,
  assertSecretDirSafe,
  readRegularFileSafe,
  srsSecretEnsure,
  validateSrsSecretHex
} from '../../nix/lib/anydbMail.js'

const MAIL_NT_FILE_MODE = 0o640,
  MAIL_NT_DIR_MODE = 0o750,
  DEFAULT_MAIL_GROUP = 'anydb',
  UINT_RE = /^\d+$/,
  etcGroupGidRead = async (
    groupName = DEFAULT_MAIL_GROUP,
    groupFile = '/etc/group'
  ) => {
    try {
      const text = await readFile(groupFile, 'utf8')
      for (const line of text.split(/\r?\n/)) {
        const parts = line.split(':')
        if (parts[0] === groupName && UINT_RE.test(parts[2] ?? '')) {
          return Number(parts[2])
        }
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err
    }
    return null
  },
  parsePortArg = (rawPorts) => {
    if (!rawPorts || rawPorts.length === 0) return [...DEFAULT_MAIL_PORT_LI]
    return rawPorts.map((entry, idx) => {
      const text = String(entry ?? '').trim()
      if (!UINT_RE.test(text)) {
        throw Error('Invalid --port[' + idx + ']: expected integer port')
      }
      const num = Number(text)
      if (!Number.isSafeInteger(num) || num < 1 || num > 65535) {
        throw Error('Invalid --port[' + idx + ']: port out of range')
      }
      return num
    })
  },
  assertRegularTargetOrMissing = async (filePath, label) => {
    try {
      const st = await lstat(filePath)
      if (st.isSymbolicLink()) {
        throw Error('Refusing symlink ' + label + ': ' + filePath)
      }
      if (!st.isFile()) {
        throw Error('Refusing non-regular ' + label + ': ' + filePath)
      }
      return st
    } catch (err) {
      if (err?.code === 'ENOENT') return null
      throw err
    }
  },
  assertRegularDirOrMissing = async (dirPath, label) => {
    try {
      const st = await lstat(dirPath)
      if (st.isSymbolicLink()) {
        throw Error('Refusing symlink ' + label + ': ' + dirPath)
      }
      if (!st.isDirectory()) {
        throw Error('Refusing non-directory ' + label + ': ' + dirPath)
      }
      return true
    } catch (err) {
      if (err?.code === 'ENOENT') return false
      throw err
    }
  },
  peekSecretSource = async ({ secretDir, envSecret }) => {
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
    if (!dirExists) {
      return {
        secret: null,
        source: 'would-generate',
        created: false,
        path: secretPath
      }
    }
    const content = await readRegularFileSafe(
      secretPath,
      'SRS secret file',
      true
    )
    if (content === null) {
      return {
        secret: null,
        source: 'would-generate',
        created: false,
        path: secretPath
      }
    }
    return {
      secret: validateSrsSecretHex(content),
      source: 'file',
      created: false,
      path: secretPath
    }
  }

// Atomically write mail.nt with mode 0640 while refusing symlink or non-regular targets.
export const mailConfigWriteAtomic = async (
  outPath,
  content,
  mode = MAIL_NT_FILE_MODE,
  {
    group = DEFAULT_MAIL_GROUP,
    groupGid,
    groupFile = '/etc/group',
    chownFn,
    canChown
  } = {}
) => {
  await assertRegularTargetOrMissing(outPath, '--out path')
  const dir = dirname(outPath),
    groupName = typeof group === 'string' ? group.trim() : '',
    allowChown = canChown ?? process.geteuid?.() === 0,
    gid =
      allowChown && groupName
        ? groupGid !== undefined
          ? groupGid
          : await etcGroupGidRead(groupName, groupFile)
        : null
  if (!(await assertRegularDirOrMissing(dir, '--out directory'))) {
    await mkdir(dir, { recursive: true, mode: MAIL_NT_DIR_MODE })
  }
  if (!(await assertRegularDirOrMissing(dir, '--out directory'))) {
    throw Error('Failed to create --out directory: ' + dir)
  }
  const tmpPath = join(
    dir,
    '.mail-nt.' + process.pid + '.' + randomBytes(6).toString('hex') + '.tmp'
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
      if (gid !== null && allowChown) {
        if (chownFn) {
          await chownFn(tmpPath, -1, gid)
        } else {
          await fh.chown(-1, gid)
        }
      }
      await fh.chmod(mode)
      const st = await fh.stat()
      if ((st.mode & 0o777) !== mode) {
        throw Error(
          'Failed to enforce 0' + mode.toString(8) + ' mode on mail.nt'
        )
      }
      await fh.sync()
    } finally {
      await fh.close()
    }
    await rename(tmpPath, outPath)
    tmpCreated = false
  } finally {
    if (tmpCreated) {
      await rm(tmpPath, { force: true }).catch(() => {})
    }
  }
}

// Validate an existing mail.nt file while refusing symlink or non-regular targets.
export const mailConfigCheckFile = async (filePath) => {
  const path = String(filePath ?? '').trim()
  if (!path) throw Error('Missing path for --check')
  const text = await readRegularFileSafe(path, '--check path', false)
  if (text === null) {
    throw Error('Missing mail.nt file: ' + path)
  }
  const result = anydbMailNtValidate(text)
  return {
    mode: 'check',
    path,
    ...result
  }
}

// Format a redacted summary without ever exposing plaintext srs_secret.
export const mailConfigSummaryFormat = (summary) => {
  if (summary.mode === 'check') {
    return [
      'mode: check',
      'path: ' + summary.path,
      'ok: ' + String(summary.ok),
      'enabled: ' + String(summary.enabled),
      'hostname: ' + String(summary.hostname),
      'port_li: ' + (summary.portLi ? summary.portLi.join(',') : 'default'),
      'srs_secret: ' + (summary.hasSrsSecret ? '<redacted>' : '(unset)'),
      'tls_pair: ' + String(summary.hasTlsPair),
      'bucket_resource_id: ' + String(summary.bucketResourceId)
    ].join('\n')
  }
  return [
    'mode: ' + summary.mode,
    'hostname: ' + summary.hostname,
    'port_li: ' + summary.portLi.join(','),
    'secret_source: ' + summary.secretSource,
    'secret_created: ' + String(summary.secretCreated),
    'secret_path: ' + (summary.secretPath ?? '(env)'),
    'srs_secret: <redacted>',
    'out_path: ' + (summary.outPath ?? '(none)'),
    'out_mode: ' + (summary.outMode ?? '(none)'),
    'tls_pair: ' + String(summary.hasTlsPair),
    'bucket_resource_id: ' + String(summary.bucketResourceId ?? null)
  ].join('\n')
}

export const mailConfigRun = async (opts = {}, deps = {}) => {
  if (opts.check) {
    if (opts.out) {
      throw Error('--check and --out cannot be used together')
    }
    return await mailConfigCheckFile(opts.check)
  }

  const dryRun = Boolean(opts.dryRun),
    secretDir = String(opts.secretDir ?? DEFAULT_MAIL_SECRET_DIR).trim(),
    envSecret = opts.envSecret,
    portLi = parsePortArg(opts.port),
    outPath = opts.out ? String(opts.out).trim() : '',
    ensureFn = deps.srsSecretEnsure ?? srsSecretEnsure

  if (outPath) {
    await assertRegularTargetOrMissing(outPath, '--out path')
  }

  const secretInfo = dryRun
      ? await peekSecretSource({ secretDir, envSecret })
      : await ensureFn({
          secretDir,
          envSecret,
          randomBytesFn: deps.randomBytesFn
        }),
    // Use a non-zero synthetic placeholder only during dry-run validation when no secret exists yet.
    buildSecret = secretInfo.secret ?? 'f'.repeat(64),
    content = anydbMailNtBuild({
      enabled: opts.enabled,
      hostname: opts.hostname,
      portLi,
      srsSecret: buildSecret,
      bucketResourceId: opts.bucketResourceId,
      tlsCertPath: opts.tlsCertPath,
      tlsKeyPath: opts.tlsKeyPath,
      tlsEnabled: opts.tlsEnabled,
      strictDmarcTempErr: opts.strictDmarcTempErr,
      forwardHttpListen: opts.forwardHttpListen,
      forwardHttpTrustProxy: opts.forwardHttpTrustProxy,
      publicBaseUrl: opts.publicBaseUrl,
      fblLocalParts: opts.fblLocalParts,
      trustedFblDomains: opts.trustedFblDomains
    }),
    validated = anydbMailNtValidate(content)

  if (!dryRun && outPath) {
    await mailConfigWriteAtomic(outPath, content, MAIL_NT_FILE_MODE, {
      group: opts.group ?? DEFAULT_MAIL_GROUP,
      groupGid: deps.groupGid,
      groupFile: deps.groupFile,
      chownFn: deps.chownFn,
      canChown: deps.canChown
    })
  }

  return {
    mode: dryRun ? 'dry-run' : 'write',
    hostname: validated.hostname,
    portLi: validated.portLi,
    secretSource: secretInfo.source,
    secretCreated: secretInfo.created,
    secretPath: secretInfo.path,
    hasTlsPair: validated.hasTlsPair,
    bucketResourceId: validated.bucketResourceId,
    outPath: outPath || null,
    outMode: !dryRun && outPath ? '0640' : null
  }
}

export const parseMailConfigArgs = (argv, env = process.env) =>
  yargs(argv)
    .scriptName('mail-config')
    .option('secret-dir', {
      type: 'string',
      default: String(env.ANYDB_MAIL_SECRET_DIR ?? DEFAULT_MAIL_SECRET_DIR),
      describe: 'Directory storing persistent 0600 srs_secret.hex'
    })
    .option('hostname', {
      type: 'string',
      describe: 'Primary SMTP hostname for mail.nt'
    })
    .option('port', {
      type: 'array',
      describe: 'SMTP listener port (repeatable, default 25 465 587)'
    })
    .option('bucket-resource-id', {
      type: 'string',
      describe: 'Positive u64 object-storage bucket resource ID'
    })
    .option('tls-cert-path', {
      type: 'string',
      describe: 'TLS certificate chain path (paired with --tls-key-path)'
    })
    .option('tls-key-path', {
      type: 'string',
      describe: 'TLS private key path (paired with --tls-cert-path)'
    })
    .option('tls-enabled', {
      type: 'boolean',
      describe: 'Explicit tls_enabled flag in mail.nt'
    })
    .option('enabled', {
      type: 'boolean',
      default: true,
      describe: 'Enable mail service in mail.nt'
    })
    .option('strict-dmarc-temp-err', {
      type: 'boolean',
      describe: 'Fail closed on transient DMARC DNS errors'
    })
    .option('forward-http-listen', {
      type: 'string',
      describe: 'Dedicated public HTTP listen socket address for forward links'
    })
    .option('forward-http-trust-proxy', {
      type: 'boolean',
      describe: 'Trust forwarding proxy IP headers on forward HTTP listener'
    })
    .option('public-base-url', {
      type: 'string',
      describe:
        'Public http:// or https:// base URL for forward confirmation links'
    })
    .option('fbl-local-parts', {
      type: 'array',
      coerce: (vals) => vals.map((v) => String(v ?? '')),
      describe: 'Allowed FBL local-parts in mail.nt (repeatable)'
    })
    .option('trusted-fbl-domains', {
      type: 'array',
      coerce: (vals) => vals.map((v) => String(v ?? '')),
      describe: 'Trusted FBL reporting domains in mail.nt (repeatable)'
    })
    .option('group', {
      type: 'string',
      default: DEFAULT_MAIL_GROUP,
      describe:
        'Group owner applied to rendered mail.nt when running as root (empty to skip)'
    })
    .option('out', {
      type: 'string',
      describe: 'Atomically write rendered mail.nt (mode 0640)'
    })
    .option('dry-run', {
      type: 'boolean',
      default: false,
      describe: 'Validate and print redacted summary without writing files'
    })
    .option('check', {
      type: 'string',
      describe: 'Validate an existing mail.nt file'
    })
    .strict()
    .help()
    .parseSync()

if (import.meta.main) {
  try {
    const argv = parseMailConfigArgs(hideBin(process.argv)),
      summary = await mailConfigRun({
        secretDir: argv.secretDir,
        envSecret: process.env.ANYDB_SRS_SECRET,
        hostname: argv.hostname,
        port: argv.port,
        bucketResourceId: argv.bucketResourceId,
        tlsCertPath: argv.tlsCertPath,
        tlsKeyPath: argv.tlsKeyPath,
        tlsEnabled: argv.tlsEnabled,
        enabled: argv.enabled,
        strictDmarcTempErr: argv.strictDmarcTempErr,
        forwardHttpListen: argv.forwardHttpListen,
        forwardHttpTrustProxy: argv.forwardHttpTrustProxy,
        publicBaseUrl: argv.publicBaseUrl,
        fblLocalParts: argv.fblLocalParts,
        trustedFblDomains: argv.trustedFblDomains,
        group: argv.group,
        out: argv.out,
        dryRun: argv.dryRun,
        check: argv.check
      })
    console.log(mailConfigSummaryFormat(summary))
  } catch (err) {
    console.error(err?.message ?? String(err))
    process.exitCode = 1
  }
}
