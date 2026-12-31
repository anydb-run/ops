import { describe, expect, test } from 'bun:test'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_MAIL_PORT_LI,
  SRS_SECRET_FILE,
  anydbMailNtBuild,
  anydbMailNtValidate,
  srsSecretEnsure,
  srsSecretGenerate,
  validateSrsSecretHex
} from '../nix/lib/anydbMail.js'
import { mailConfigWriteAtomic } from '../tool/mail/config.js'

const CLI_PATH = join(import.meta.dir, '../tool/mail/config.js'),
  SAMPLE_SECRET_UPPER =
    'A1B2C3D4E5F60718293A4B5C6D7E8F90123456789ABCDEF0FEDCBA9876543210',
  SAMPLE_SECRET = SAMPLE_SECRET_UPPER.toLowerCase(),
  runCli = (args, env = {}) => {
    const proc = Bun.spawnSync([process.execPath, CLI_PATH, ...args], {
      env: { ...process.env, ...env },
      stdout: 'pipe',
      stderr: 'pipe'
    })
    return {
      exitCode: proc.exitCode,
      stdout: proc.stdout.toString('utf8'),
      stderr: proc.stderr.toString('utf8')
    }
  }

describe('anydbMail SRS secret helpers', () => {
  test('validateSrsSecretHex normalizes valid hex and rejects invalid/all-zero without leaking input', () => {
    expect(validateSrsSecretHex('  ' + SAMPLE_SECRET_UPPER + '\n')).toBe(
      SAMPLE_SECRET
    )

    const badCases = [
      '0x' + SAMPLE_SECRET,
      SAMPLE_SECRET.slice(0, 62),
      SAMPLE_SECRET + 'aa',
      'g'.repeat(64),
      '0'.repeat(64),
      SAMPLE_SECRET.slice(0, 32) + ' ' + SAMPLE_SECRET.slice(32),
      ''
    ]
    for (const bad of badCases) {
      let caught = null
      try {
        validateSrsSecretHex(bad)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeTruthy()
      if (bad) {
        expect(caught.message).not.toContain(bad)
      }
    }
    expect(() => validateSrsSecretHex(12345)).toThrow()
  })

  test('srsSecretGenerate returns non-zero 64-char hex and retries zero draws', () => {
    const generated = srsSecretGenerate()
    expect(generated).toMatch(/^[0-9a-f]{64}$/)
    expect(generated).not.toBe('0'.repeat(64))

    let calls = 0
    const retrySecret = srsSecretGenerate(() => {
      calls += 1
      return calls < 3 ? Buffer.alloc(32, 0) : Buffer.alloc(32, 0xab)
    })
    expect(calls).toBe(3)
    expect(retrySecret).toBe('ab'.repeat(32))

    let alwaysZeroCalls = 0
    expect(() =>
      srsSecretGenerate(() => {
        alwaysZeroCalls += 1
        return Buffer.alloc(32, 0)
      })
    ).toThrow('8 attempts')
    expect(alwaysZeroCalls).toBe(8)
  })

  test('srsSecretEnsure supports env override without disk writes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anydb-mail-env-')),
      secretDir = join(dir, 'nested-secret')
    try {
      const res = await srsSecretEnsure({
        secretDir,
        envSecret: SAMPLE_SECRET_UPPER
      })
      expect(res).toEqual({
        secret: SAMPLE_SECRET,
        source: 'env',
        created: false,
        path: null
      })
      await expect(lstat(secretDir)).rejects.toThrow()

      let caught = null
      try {
        await srsSecretEnsure({
          secretDir,
          envSecret: 'z'.repeat(64)
        })
      } catch (err) {
        caught = err
      }
      expect(caught).toBeTruthy()
      expect(caught.message).not.toContain('z'.repeat(64))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('srsSecretEnsure creates 0700 dir and 0600 file, then reuses persisted secret', async () => {
    const root = await mkdtemp(join(tmpdir(), 'anydb-mail-sec-')),
      secretDir = join(root, 'secrets')
    try {
      const first = await srsSecretEnsure({ secretDir })
      expect(first.created).toBe(true)
      expect(first.source).toBe('generated')
      expect(first.path).toBe(join(secretDir, SRS_SECRET_FILE))

      const dirStat = await lstat(secretDir),
        fileStat = await lstat(first.path)
      expect(dirStat.mode & 0o777).toBe(0o700)
      expect(fileStat.mode & 0o777).toBe(0o600)

      const second = await srsSecretEnsure({ secretDir })
      expect(second.created).toBe(false)
      expect(second.source).toBe('file')
      expect(second.secret).toBe(first.secret)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('srsSecretEnsure rejects symlink, non-regular file, insecure perms, and corrupt content', async () => {
    const root = await mkdtemp(join(tmpdir(), 'anydb-mail-sec-bad-'))
    try {
      // Symlink secret file
      const symDir = join(root, 'sym-file'),
        targetFile = join(root, 'real.hex')
      await mkdir(symDir, { mode: 0o700 })
      await writeFile(targetFile, SAMPLE_SECRET + '\n', { mode: 0o600 })
      await symlink(targetFile, join(symDir, SRS_SECRET_FILE))
      await expect(srsSecretEnsure({ secretDir: symDir })).rejects.toThrow(
        'symlink'
      )

      // Symlink secret dir
      const realDir = join(root, 'real-dir'),
        symLinkDir = join(root, 'link-dir')
      await mkdir(realDir, { mode: 0o700 })
      await symlink(realDir, symLinkDir)
      await expect(srsSecretEnsure({ secretDir: symLinkDir })).rejects.toThrow(
        'symlink'
      )

      // Non-regular entry (directory)
      const nonRegDir = join(root, 'non-reg')
      await mkdir(join(nonRegDir, SRS_SECRET_FILE), {
        recursive: true,
        mode: 0o700
      })
      await expect(srsSecretEnsure({ secretDir: nonRegDir })).rejects.toThrow(
        'non-regular'
      )

      // Loose permissions (0640, 0644, 0604)
      const permDir = join(root, 'perm-dir'),
        permFile = join(permDir, SRS_SECRET_FILE)
      await mkdir(permDir, { mode: 0o700 })
      await writeFile(permFile, SAMPLE_SECRET + '\n', { mode: 0o600 })
      for (const badMode of [0o640, 0o644, 0o604]) {
        await chmod(permFile, badMode)
        await expect(srsSecretEnsure({ secretDir: permDir })).rejects.toThrow(
          'insecure permissions'
        )
      }

      // Insecure permissions on existing secretDir (0755, 0777, 0750)
      const looseDir = join(root, 'loose-dir')
      await mkdir(looseDir, { mode: 0o700 })
      for (const badDirMode of [0o755, 0o777, 0o750]) {
        await chmod(looseDir, badDirMode)
        await expect(srsSecretEnsure({ secretDir: looseDir })).rejects.toThrow(
          'insecure permissions'
        )
      }

      // Corrupt / all-zero content without echoing secret
      const corruptDir = join(root, 'corrupt-dir'),
        corruptFile = join(corruptDir, SRS_SECRET_FILE),
        corruptValue = '0'.repeat(64)
      await mkdir(corruptDir, { mode: 0o700 })
      await writeFile(corruptFile, corruptValue + '\n', { mode: 0o600 })
      await chmod(corruptFile, 0o600)
      let caught = null
      try {
        await srsSecretEnsure({ secretDir: corruptDir })
      } catch (err) {
        caught = err
      }
      expect(caught).toBeTruthy()
      expect(caught.message).not.toContain(corruptValue)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('concurrent srsSecretEnsure calls return the same secret without overwriting', async () => {
    const root = await mkdtemp(join(tmpdir(), 'anydb-mail-sec-race-')),
      secretDir = join(root, 'nested', 'secrets')
    try {
      const results = await Promise.all(
        Array.from({ length: 8 }, () => srsSecretEnsure({ secretDir }))
      )
      const uniqueSecrets = new Set(results.map((entry) => entry.secret))
      expect(uniqueSecrets.size).toBe(1)
      expect(results.filter((entry) => entry.created).length).toBe(1)
      expect(
        results.filter((entry) => entry.source === 'generated').length
      ).toBe(1)
      expect(results.filter((entry) => entry.source === 'file').length).toBe(7)

      const secretPath = join(secretDir, SRS_SECRET_FILE),
        persisted = (await readFile(secretPath, 'utf8')).trim()
      expect(persisted).toBe(results[0].secret)
      expect((await lstat(secretDir)).mode & 0o777).toBe(0o700)
      expect((await lstat(secretPath)).mode & 0o777).toBe(0o600)
      expect(await readdir(secretDir)).toEqual([SRS_SECRET_FILE])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('anydbMail NestedText builder and validator', () => {
  test('anydbMailNtBuild renders deterministic multi-line NestedText without inline lists', () => {
    const text = anydbMailNtBuild({
      enabled: true,
      hostname: 'mx1.example.test',
      portLi: [...DEFAULT_MAIL_PORT_LI],
      maxMsgByte: 26214400,
      authCacheTtlMs: 300000,
      authCacheMaxByte: 1048576,
      outboundConcurrency: 32,
      tlsCertPath: '/etc/anydb/tls/fullchain.pem',
      tlsKeyPath: '/etc/anydb/tls/privkey.pem',
      tlsEnabled: true,
      memBudgetByte: 16777216,
      maxReceivedHops: 25,
      maxInternalForwardHops: 3,
      loopDedupTtlMs: 600000,
      strictDmarcTempErr: false,
      srsSecret: SAMPLE_SECRET_UPPER,
      fblLocalParts: ['FBL', 'abuse'],
      trustedFblDomains: ['Feedback.Example.Test'],
      bucketResourceId: 42,
      forwardHttpListen: '127.0.0.1:8080',
      forwardHttpTrustProxy: false,
      publicBaseUrl: 'https://mail.example.test/'
    })

    expect(text).toContain('port_li:\n  - 25\n  - 465\n  - 587\n')
    expect(text).toContain('fbl_local_parts:\n  - fbl\n  - abuse\n')
    expect(text).toContain('trusted_fbl_domains:\n  - feedback.example.test\n')
    expect(text).not.toContain('[')
    expect(text).toContain('srs_secret: ' + SAMPLE_SECRET)
    expect(text).toContain('public_base_url: https://mail.example.test\n')
    expect(
      text.indexOf('hostname:') < text.indexOf('port_li:') &&
        text.indexOf('port_li:') < text.indexOf('srs_secret:') &&
        text.indexOf('srs_secret:') < text.indexOf('bucket_resource_id:')
    ).toBe(true)

    const summary = anydbMailNtValidate(text)
    expect(summary.ok).toBe(true)
    expect(summary.hasSrsSecret).toBe(true)
    expect(summary.portLi).toEqual([25, 465, 587])
    expect(summary.bucketResourceId).toBe(42)
    expect(JSON.stringify(summary)).not.toContain(SAMPLE_SECRET)
  })

  test('anydbMailNtBuild enforces strict validation and redacts srsSecret in errors', () => {
    const base = {
      hostname: 'mx1.example.test',
      srsSecret: SAMPLE_SECRET,
      bucketResourceId: 1
    }

    expect(() =>
      anydbMailNtBuild({
        hostname: 'mx1.example.test',
        srsSecret: SAMPLE_SECRET
      })
    ).toThrow('bucket_resource_id')
    expect(() => anydbMailNtBuild({ ...base, bucketResourceId: null })).toThrow(
      'bucket_resource_id'
    )

    expect(() => anydbMailNtBuild({ ...base, enabled: 'true' })).toThrow()
    expect(() => anydbMailNtBuild({ ...base, hostname: '' })).toThrow()
    expect(() =>
      anydbMailNtBuild({ ...base, hostname: 'mx1.example.test\nevil: true' })
    ).toThrow()
    expect(() => anydbMailNtBuild({ ...base, portLi: [] })).toThrow()
    expect(() => anydbMailNtBuild({ ...base, portLi: [0] })).toThrow()
    expect(() => anydbMailNtBuild({ ...base, portLi: [65536] })).toThrow()
    expect(() => anydbMailNtBuild({ ...base, bucketResourceId: 0 })).toThrow()
    expect(() => anydbMailNtBuild({ ...base, bucketResourceId: -1 })).toThrow()
    expect(() => anydbMailNtBuild({ ...base, bucketResourceId: '0' })).toThrow()
    expect(() => anydbMailNtBuild({ ...base, bucketResourceId: 0n })).toThrow()
    expect(() => anydbMailNtBuild({ ...base, bucketResourceId: '' })).toThrow()
    expect(() =>
      anydbMailNtBuild({
        ...base,
        bucketResourceId: '18446744073709551616'
      })
    ).toThrow()
    expect(() =>
      anydbMailNtBuild({
        ...base,
        bucketResourceId: 18446744073709551616n
      })
    ).toThrow()
    const u64MaxStr = '18446744073709551615'
    const u64Nt = anydbMailNtBuild({
      ...base,
      bucketResourceId: u64MaxStr
    })
    expect(u64Nt).toContain('bucket_resource_id: ' + u64MaxStr + '\n')
    expect(anydbMailNtValidate(u64Nt).bucketResourceId).toBe(u64MaxStr)
    const u64BigNt = anydbMailNtBuild({
      ...base,
      bucketResourceId: 18446744073709551615n
    })
    expect(u64BigNt).toContain('bucket_resource_id: ' + u64MaxStr + '\n')
    expect(() =>
      anydbMailNtBuild({ ...base, tlsCertPath: '/etc/tls/cert.pem' })
    ).toThrow()
    expect(() => anydbMailNtBuild({ ...base, tlsEnabled: true })).toThrow()
    expect(() =>
      anydbMailNtBuild({ ...base, strictDmarcTempErr: 'false' })
    ).toThrow()
    expect(() =>
      anydbMailNtBuild({ ...base, forwardHttpTrustProxy: 1 })
    ).toThrow()
    expect(() =>
      anydbMailNtBuild({ ...base, publicBaseUrl: 'ftp://mail.example.test' })
    ).toThrow()
    expect(() => anydbMailNtBuild({ ...base, maxMsgByte: 0 })).toThrow()
    expect(() => anydbMailNtBuild({ ...base, authCacheTtlMs: -1 })).toThrow()
    expect(() =>
      anydbMailNtBuild({ ...base, outboundConcurrency: 70000 })
    ).toThrow()

    const badSecret = 'deadbeef'.repeat(7) + 'zzzzzzzz'
    let caught = null
    try {
      anydbMailNtBuild({ ...base, srsSecret: badSecret })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeTruthy()
    expect(caught.message).not.toContain(badSecret)
  })

  test('anydbMailNtValidate rejects unknown keys, inline lists, bad secret, zero bucket, and unpaired TLS', () => {
    const unknownKey = 'maybe_secret_before_colon_987654'
    let unknownErr = null
    try {
      anydbMailNtValidate('hostname: mx1.example.test\n' + unknownKey + ': 1\n')
    } catch (err) {
      unknownErr = err
    }
    expect(unknownErr).toBeTruthy()
    expect(unknownErr.message).toContain('line 2')
    expect(unknownErr.message).toContain('unknown field')
    expect(unknownErr.message).not.toContain(unknownKey)

    expect(() => anydbMailNtValidate('port_li: [25, 465]\n')).toThrow(
      'inline list'
    )
    expect(() =>
      anydbMailNtValidate('fbl_local_parts: [fbl, abuse]\n')
    ).toThrow('inline list')
    expect(() =>
      anydbMailNtValidate('trusted_fbl_domains: [a.test]\n')
    ).toThrow('inline list')
    expect(() => anydbMailNtValidate('fbl_local_parts: [a] # x\n')).toThrow(
      'inline list'
    )
    expect(() =>
      anydbMailNtValidate('trusted_fbl_domains: [a.test] # x\n')
    ).toThrow('inline list')
    expect(() => anydbMailNtValidate('port_li:\n  - [25]\n')).toThrow(
      'inline list'
    )
    expect(() => anydbMailNtValidate('fbl_local_parts:\n  - [a]\n')).toThrow(
      'inline list'
    )
    expect(() =>
      anydbMailNtValidate('trusted_fbl_domains:\n  - [a.test] # trailing\n')
    ).toThrow('inline list')
    expect(() => anydbMailNtValidate('port_li:\n  - 25\n    - 587\n')).toThrow(
      'inconsistent list indentation'
    )

    const emptyLists = anydbMailNtValidate(
      'hostname: mx1.example.test\nfbl_local_parts:\ntrusted_fbl_domains:\nbucket_resource_id: 1\n'
    )
    expect(emptyLists.ok).toBe(true)
    const emptyCommaLists = anydbMailNtValidate(
      'hostname: mx1.example.test\nfbl_local_parts: ,\ntrusted_fbl_domains:  ,  \nbucket_resource_id: 1\n'
    )
    expect(emptyCommaLists.ok).toBe(true)
    expect(
      anydbMailNtValidate(
        'forward_http_listen: [::1]:8080\nbucket_resource_id: 1\n'
      ).ok
    ).toBe(true)

    expect(() =>
      anydbMailNtValidate('port_li:\n  - 25\nports:\n  - 465\n')
    ).toThrow('conflicting fields')
    expect(() =>
      anydbMailNtValidate(
        'tls_cert_path: /etc/tls/a.pem\ntls_cert: /etc/tls/b.pem\ntls_key_path: /etc/tls/k.pem\n'
      )
    ).toThrow('conflicting fields')
    expect(() =>
      anydbMailNtValidate(
        'tls_cert_path: /etc/tls/a.pem\ntls_key_path: /etc/tls/k1.pem\ntls_key: /etc/tls/k2.pem\n'
      )
    ).toThrow('conflicting fields')

    expect(() => anydbMailNtValidate('port_li:\n  - 0\n')).toThrow()
    expect(() =>
      anydbMailNtValidate(
        'hostname: mx1.example.test\nsrs_secret: ' + SAMPLE_SECRET + '\n'
      )
    ).toThrow('missing non-zero bucket_resource_id')
    expect(() => anydbMailNtValidate('bucket_resource_id: 0\n')).toThrow()
    expect(() => anydbMailNtValidate('bucket_resource_id: \n')).toThrow()
    expect(() =>
      anydbMailNtValidate('bucket_resource_id: 18446744073709551616\n')
    ).toThrow()
    expect(
      anydbMailNtValidate('bucket_resource_id: 18446744073709551615\n')
        .bucketResourceId
    ).toBe('18446744073709551615')
    expect(() =>
      anydbMailNtValidate('tls_cert_path: /etc/tls/cert.pem\n')
    ).toThrow('together')
    expect(() => anydbMailNtValidate('tls_enabled: true\n')).toThrow('requires')
    expect(() => anydbMailNtValidate('hostname: a\nhostname: b\n')).toThrow(
      'duplicate'
    )

    const allZero = '0'.repeat(64)
    let caught = null
    try {
      anydbMailNtValidate('srs_secret: ' + allZero + '\n')
    } catch (err) {
      caught = err
    }
    expect(caught).toBeTruthy()
    expect(caught.message).not.toContain(allZero)
  })
})

describe('ops/tool/mail/config.js CLI', () => {
  test('supports --dry-run without writing files or exposing srs_secret', async () => {
    const root = await mkdtemp(join(tmpdir(), 'anydb-mail-cli-dry-')),
      secretDir = join(root, 'secret'),
      outPath = join(root, 'mail.nt')
    try {
      const res = runCli(
        [
          '--secret-dir',
          secretDir,
          '--hostname',
          'mx1.example.test',
          '--port',
          '25',
          '--port',
          '587',
          '--bucket-resource-id',
          '7',
          '--out',
          outPath,
          '--dry-run'
        ],
        { ANYDB_SRS_SECRET: SAMPLE_SECRET }
      )
      expect(res.exitCode).toBe(0)
      expect(res.stdout).toContain('mode: dry-run')
      expect(res.stdout).toContain('srs_secret: <redacted>')
      expect(res.stdout).not.toContain(SAMPLE_SECRET)
      expect(res.stderr).not.toContain(SAMPLE_SECRET)
      await expect(lstat(secretDir)).rejects.toThrow()
      await expect(lstat(outPath)).rejects.toThrow()

      // --dry-run rejects empty/whitespace --secret-dir
      for (const badDir of ['', '   ']) {
        const emptyDirRes = runCli([
          '--secret-dir',
          badDir,
          '--hostname',
          'mx1.example.test',
          '--dry-run'
        ])
        expect(emptyDirRes.exitCode).not.toBe(0)
        expect(emptyDirRes.stderr).toContain('empty')
      }

      // --dry-run rejects symlink secretDir
      const realSecretDir = join(root, 'real-secret-dir'),
        symSecretDir = join(root, 'sym-secret-dir')
      await mkdir(realSecretDir, { mode: 0o700 })
      await symlink(realSecretDir, symSecretDir)
      const symDirRes = runCli([
        '--secret-dir',
        symSecretDir,
        '--hostname',
        'mx1.example.test',
        '--dry-run'
      ])
      expect(symDirRes.exitCode).not.toBe(0)
      expect(symDirRes.stderr).toContain('symlink')

      // --dry-run rejects insecure permissions on secretDir
      await chmod(realSecretDir, 0o755)
      const looseDirRes = runCli([
        '--secret-dir',
        realSecretDir,
        '--hostname',
        'mx1.example.test',
        '--dry-run'
      ])
      expect(looseDirRes.exitCode).not.toBe(0)
      expect(looseDirRes.stderr).toContain('insecure permissions')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('writes 0700 secret dir, 0600 secret file, 0640 mail.nt, reuses secret, and checks valid/invalid files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'anydb-mail-cli-out-')),
      secretDir = join(root, 'secret'),
      outPath = join(root, 'etc', 'mail.nt')
    try {
      const first = runCli([
        '--secret-dir',
        secretDir,
        '--hostname',
        'mx1.example.test',
        '--port',
        '25',
        '--port',
        '465',
        '--port',
        '587',
        '--bucket-resource-id',
        '18446744073709551615',
        '--fbl-local-parts',
        'FBL',
        '--fbl-local-parts',
        'abuse',
        '--trusted-fbl-domains',
        'Feedback.Example.Test',
        '--tls-cert-path',
        '/etc/tls/fullchain.pem',
        '--tls-key-path',
        '/etc/tls/privkey.pem',
        '--out',
        outPath
      ])
      expect(first.exitCode).toBe(0)
      expect(first.stdout).toContain('secret_created: true')
      expect(first.stdout).toContain('out_mode: 0640')
      expect(first.stdout).toContain('bucket_resource_id: 18446744073709551615')

      const secretPath = join(secretDir, SRS_SECRET_FILE),
        persistedSecret = (await readFile(secretPath, 'utf8')).trim(),
        mailNtText = await readFile(outPath, 'utf8')
      expect(first.stdout).not.toContain(persistedSecret)
      expect((await lstat(secretDir)).mode & 0o777).toBe(0o700)
      expect((await lstat(secretPath)).mode & 0o777).toBe(0o600)
      expect((await lstat(outPath)).mode & 0o777).toBe(0o640)
      expect(mailNtText).toContain('port_li:\n  - 25\n  - 465\n  - 587\n')
      expect(mailNtText).toContain('bucket_resource_id: 18446744073709551615\n')
      expect(mailNtText).toContain('fbl_local_parts:\n  - fbl\n  - abuse\n')
      expect(mailNtText).toContain(
        'trusted_fbl_domains:\n  - feedback.example.test\n'
      )
      expect(mailNtText).toContain('srs_secret: ' + persistedSecret)

      // Missing or zero bucket_resource_id rejected on CLI write.
      for (const extraArgs of [[], ['--bucket-resource-id', '0']]) {
        const badBucketRes = runCli([
          '--secret-dir',
          secretDir,
          '--hostname',
          'mx1.example.test',
          ...extraArgs,
          '--dry-run'
        ])
        expect(badBucketRes.exitCode).not.toBe(0)
        expect(badBucketRes.stderr).toContain('bucket_resource_id')
      }

      // Re-run reuses persisted secret
      const second = runCli([
        '--secret-dir',
        secretDir,
        '--hostname',
        'mx1.example.test',
        '--bucket-resource-id',
        '7',
        '--out',
        outPath
      ])
      expect(second.exitCode).toBe(0)
      expect(second.stdout).toContain('secret_created: false')
      expect(second.stdout).toContain('secret_source: file')
      expect(second.stdout).not.toContain(persistedSecret)

      // --check passes without leaking secret
      const checkOk = runCli(['--check', outPath])
      expect(checkOk.exitCode).toBe(0)
      expect(checkOk.stdout).toContain('ok: true')
      expect(checkOk.stdout).toContain('srs_secret: <redacted>')
      expect(checkOk.stdout).not.toContain(persistedSecret)

      // --out refuses symlink target
      const realTarget = join(root, 'target.nt'),
        symOut = join(root, 'link.nt')
      await writeFile(realTarget, 'hostname: old\n', { mode: 0o640 })
      await symlink(realTarget, symOut)
      const symOutRes = runCli([
        '--secret-dir',
        secretDir,
        '--hostname',
        'mx1.example.test',
        '--bucket-resource-id',
        '7',
        '--out',
        symOut
      ])
      expect(symOutRes.exitCode).not.toBe(0)
      expect(symOutRes.stderr).toContain('symlink')

      // --out refuses symlink parent directory
      const realOutDir = join(root, 'real-out-dir'),
        symOutDir = join(root, 'sym-out-dir')
      await mkdir(realOutDir, { mode: 0o750 })
      await symlink(realOutDir, symOutDir)
      const symOutDirRes = runCli([
        '--secret-dir',
        secretDir,
        '--hostname',
        'mx1.example.test',
        '--bucket-resource-id',
        '7',
        '--out',
        join(symOutDir, 'mail.nt')
      ])
      expect(symOutDirRes.exitCode).not.toBe(0)
      expect(symOutDirRes.stderr).toContain('symlink')

      // --check refuses symlink target
      const symCheckRes = runCli(['--check', symOut])
      expect(symCheckRes.exitCode).not.toBe(0)
      expect(symCheckRes.stderr).toContain('symlink')

      // --check rejects missing bucket_resource_id
      const missingBucketNt = join(root, 'missing-bucket.nt')
      await writeFile(
        missingBucketNt,
        'hostname: mx1.example.test\nsrs_secret: ' + SAMPLE_SECRET + '\n',
        { mode: 0o640 }
      )
      const checkMissingBucket = runCli(['--check', missingBucketNt])
      expect(checkMissingBucket.exitCode).not.toBe(0)
      expect(checkMissingBucket.stderr).toContain('bucket_resource_id')

      // --check rejects invalid mail.nt without leaking secret
      const badNt = join(root, 'bad.nt'),
        badSecret = '0'.repeat(64)
      await writeFile(badNt, 'srs_secret: ' + badSecret + '\n', { mode: 0o640 })
      const checkBad = runCli(['--check', badNt])
      expect(checkBad.exitCode).not.toBe(0)
      expect(checkBad.stderr).not.toContain(badSecret)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('mailConfigWriteAtomic applies group chown only when root and group exists', async () => {
    const root = await mkdtemp(join(tmpdir(), 'anydb-mail-chown-')),
      outPath = join(root, 'mail.nt'),
      groupFile = join(root, 'group')
    try {
      await writeFile(groupFile, 'root:x:0:\nanydb:x:987:\n', 'utf8')
      const calls = []
      await mailConfigWriteAtomic(outPath, 'hostname: mx1.test\n', 0o640, {
        group: 'anydb',
        groupFile,
        canChown: true,
        chownFn: async (path, uid, gid) => {
          calls.push({ path, uid, gid })
        }
      })
      expect(calls).toHaveLength(1)
      expect(calls[0].uid).toBe(-1)
      expect(calls[0].gid).toBe(987)

      calls.length = 0
      await mailConfigWriteAtomic(outPath, 'hostname: mx1.test\n', 0o640, {
        group: 'missing-group',
        groupFile,
        canChown: true,
        chownFn: async (path, uid, gid) => {
          calls.push({ path, uid, gid })
        }
      })
      expect(calls).toHaveLength(0)

      await mailConfigWriteAtomic(outPath, 'hostname: mx1.test\n', 0o640, {
        group: 'anydb',
        groupFile,
        canChown: false,
        chownFn: async (path, uid, gid) => {
          calls.push({ path, uid, gid })
        }
      })
      expect(calls).toHaveLength(0)

      await mailConfigWriteAtomic(outPath, 'hostname: mx1.test\n', 0o640, {
        group: '',
        groupFile,
        canChown: true,
        chownFn: async (path, uid, gid) => {
          calls.push({ path, uid, gid })
        }
      })
      expect(calls).toHaveLength(0)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
