import { PGlite } from '@electric-sql/pglite'
import { describe, expect, test } from 'bun:test'
import {
  chmod,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MAIL_CERT_HOST_LI,
  ensureSmtpCredFile,
  formatImportSummary,
  mailImportRun,
  maskCertAccount,
  parseImportArgs
} from '../tool/mail/import.js'

const CERT_SQL_DIR = join(import.meta.dirname, '../../anydb/proto/cert/sql'),
  FAKE_AK = 'TEST-HUAWEI-ACCESS-KEY-DO-NOT-LEAK',
  FAKE_SK = 'TEST-HUAWEI-SECRET-KEY-DO-NOT-LEAK',
  makeSiteFixtures = () => {
    const sites = [
        [
          'anydb.run',
          'cloud/huawei/global/mail.js',
          'cloud/aliyun/mail/_.js',
          undefined,
          [],
          [
            's3/backblaze/mail.js',
            'https://s3.example.test/bucket',
            'index.html'
          ],
          false,
          [],
          'anydb.run'
        ],
        [
          'docs.example.org',
          'cloud/huawei/global/mail.js',
          undefined,
          undefined,
          [],
          [
            's3/backblaze/docs.js',
            'https://s3.example.test/docs',
            'index.html'
          ],
          false,
          [],
          'docs.example.org'
        ]
      ],
      configRead = async (path) => {
        if (path === 'cloud/huawei/global/mail.js') {
          return {
            ACCOUNT: 'mail-huawei-owner',
            default: [FAKE_AK, FAKE_SK]
          }
        }
        if (path === 'cloud/aliyun/mail/_.js') {
          return {
            ACCOUNT: 'mail-aliyun-owner',
            default: ['TEST-ALIYUN-AK-SECRET', 'TEST-ALIYUN-SK-SECRET']
          }
        }
        throw Error('Unexpected config read: ' + path)
      }
    return { sites, configRead }
  },
  pgliteClientCreate = async () => {
    const db = new PGlite(),
      certSqlFiles = [
        '00_schema.sql',
        '10_common.sql',
        '20_cert.sql',
        '30_cdn.sql',
        '35_saas.sql',
        '36_push.sql',
        '40_trigger.sql',
        '50_cron.sql'
      ]

    await db.exec(`
      CREATE SCHEMA IF NOT EXISTS anydb;
      CREATE SCHEMA IF NOT EXISTS cron;

      CREATE OR REPLACE FUNCTION anydb.invoke()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RETURN NEW;
      END $$;

      CREATE TABLE IF NOT EXISTS cron.job (
        jobname TEXT PRIMARY KEY,
        schedule TEXT NOT NULL,
        command TEXT NOT NULL
      );

      CREATE OR REPLACE FUNCTION cron.schedule(p_name text, p_sched text, p_cmd text)
      RETURNS bigint LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO cron.job(jobname, schedule, command)
        VALUES (p_name, p_sched, p_cmd)
        ON CONFLICT (jobname) DO UPDATE
          SET schedule = EXCLUDED.schedule,
              command = EXCLUDED.command;
        RETURN 1;
      END $$;

      CREATE TABLE IF NOT EXISTS anydb.mail_service_state (
        id INTEGER PRIMARY KEY,
        enabled BOOLEAN NOT NULL
      );

      CREATE TABLE IF NOT EXISTS anydb.mail_quota_group (
        group_name TEXT PRIMARY KEY,
        daily_send_limit BIGINT NOT NULL,
        burst_per_min INTEGER NOT NULL,
        daily_forward_limit BIGINT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS anydb.mail_domain (
        domain_norm TEXT PRIMARY KEY,
        bind_mode SMALLINT NOT NULL,
        quota_group TEXT NOT NULL,
        recv_verify_state SMALLINT NOT NULL DEFAULT 0,
        recv_gate_ok BOOLEAN NOT NULL DEFAULT FALSE,
        send_verify_state SMALLINT NOT NULL DEFAULT 0,
        send_gate_ok BOOLEAN NOT NULL DEFAULT FALSE,
        verify_calls INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS anydb.mail_forward_dest (
        email TEXT PRIMARY KEY,
        pre_verified BOOLEAN NOT NULL DEFAULT FALSE
      );

      CREATE TABLE IF NOT EXISTS anydb.mail_route (
        domain TEXT NOT NULL,
        priority INTEGER NOT NULL,
        match_kind TEXT NOT NULL,
        pattern TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT NOT NULL,
        PRIMARY KEY (domain, match_kind, pattern)
      );

      CREATE TABLE IF NOT EXISTS anydb.mail_account (
        domain TEXT NOT NULL,
        local_part TEXT NOT NULL,
        pw_digest TEXT NOT NULL,
        send_enabled BOOLEAN NOT NULL,
        recv_enabled BOOLEAN NOT NULL,
        enabled BOOLEAN NOT NULL,
        PRIMARY KEY (domain, local_part)
      );

      CREATE OR REPLACE FUNCTION anydb.mail_enable()
      RETURNS void LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO anydb.mail_service_state(id, enabled) VALUES (1, TRUE)
        ON CONFLICT (id) DO UPDATE SET enabled = TRUE;
      END $$;

      CREATE OR REPLACE FUNCTION anydb.mail_domain_bind(p_domain text, p_mode text, p_group text)
      RETURNS jsonb LANGUAGE plpgsql AS $$
      DECLARE
        v_mode smallint := CASE p_mode
          WHEN 'recv_only' THEN 1
          WHEN 'send_only' THEN 2
          ELSE 3
        END;
      BEGIN
        INSERT INTO anydb.mail_domain(domain_norm, bind_mode, quota_group)
        VALUES (p_domain, v_mode, p_group)
        ON CONFLICT (domain_norm) DO UPDATE
          SET bind_mode = EXCLUDED.bind_mode,
              quota_group = EXCLUDED.quota_group;
        RETURN '[]'::jsonb;
      END $$;

      CREATE OR REPLACE FUNCTION anydb.mail_quota_group_set(
        p_name text, p_daily_send bigint, p_burst_per_min integer, p_daily_forward bigint
      )
      RETURNS jsonb LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO anydb.mail_quota_group(
          group_name, daily_send_limit, burst_per_min, daily_forward_limit
        )
        VALUES (p_name, p_daily_send, p_burst_per_min, p_daily_forward)
        ON CONFLICT (group_name) DO UPDATE
          SET daily_send_limit = EXCLUDED.daily_send_limit,
              burst_per_min = EXCLUDED.burst_per_min,
              daily_forward_limit = EXCLUDED.daily_forward_limit;
        RETURN jsonb_build_object(
          'group_name', p_name,
          'daily_send_limit', p_daily_send,
          'burst_per_min', p_burst_per_min,
          'daily_forward_limit', p_daily_forward
        );
      END $$;

      CREATE OR REPLACE FUNCTION anydb.mail_forward_dest_set(p_email text, pre_verified boolean DEFAULT FALSE)
      RETURNS void LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO anydb.mail_forward_dest(email, pre_verified)
        VALUES (p_email, pre_verified)
        ON CONFLICT (email) DO UPDATE
          SET pre_verified = anydb.mail_forward_dest.pre_verified OR EXCLUDED.pre_verified;
      END $$;

      CREATE OR REPLACE FUNCTION anydb.mail_route_set(
        p_domain text, p_priority integer, p_kind text, p_pattern text, p_action text, p_target text
      )
      RETURNS void LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO anydb.mail_route(domain, priority, match_kind, pattern, action, target)
        VALUES (p_domain, p_priority, p_kind, p_pattern, p_action, p_target)
        ON CONFLICT (domain, match_kind, pattern) DO UPDATE
          SET priority = EXCLUDED.priority,
              action = EXCLUDED.action,
              target = EXCLUDED.target;
      END $$;

      CREATE OR REPLACE FUNCTION anydb.mail_domain_verify(p_domain text)
      RETURNS jsonb LANGUAGE plpgsql AS $$
      DECLARE
        v_calls integer;
      BEGIN
        SELECT verify_calls INTO v_calls FROM anydb.mail_domain WHERE domain_norm = p_domain;
        IF v_calls IS NULL THEN
          RAISE EXCEPTION 'mail domain "%" not found', p_domain USING ERRCODE = '22023';
        END IF;
        IF v_calls >= 1 THEN
          RAISE EXCEPTION 'manual DNS refresh cooldown active (45000ms remaining)' USING ERRCODE = '54000';
        END IF;
        UPDATE anydb.mail_domain
          SET recv_verify_state = 1,
              recv_gate_ok = TRUE,
              send_verify_state = 1,
              send_gate_ok = TRUE,
              verify_calls = verify_calls + 1
          WHERE domain_norm = p_domain;
        RETURN jsonb_build_object(
          'domain', p_domain,
          'recv_verify_state', 1,
          'recv_gate_ok', TRUE,
          'send_verify_state', 1,
          'send_gate_ok', TRUE
        );
      END $$;

      CREATE OR REPLACE FUNCTION anydb.mail_account_set(
        p_domain text, p_local text, p_password text,
        p_send boolean, p_recv boolean, p_enabled boolean
      )
      RETURNS void LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO anydb.mail_account(domain, local_part, pw_digest, send_enabled, recv_enabled, enabled)
        VALUES (p_domain, p_local, md5(p_password), p_send, p_recv, p_enabled)
        ON CONFLICT (domain, local_part) DO UPDATE
          SET pw_digest = EXCLUDED.pw_digest,
              send_enabled = EXCLUDED.send_enabled,
              recv_enabled = EXCLUDED.recv_enabled,
              enabled = EXCLUDED.enabled;
      END $$;

      CREATE OR REPLACE FUNCTION anydb.mail_dkim_ensure(
        p_domain text, p_include_warmup boolean DEFAULT FALSE
      )
      RETURNS jsonb LANGUAGE plpgsql AS $$
      BEGIN
        RETURN jsonb_build_object(
          'ok', TRUE,
          'domain', p_domain,
          'tenant_id', 1,
          'domain_id', 77,
          'created', TRUE,
          'enc_secret', 'MUST-NEVER-BE-PERSISTED',
          'slots', jsonb_build_array(
            jsonb_build_object(
              'slot', 0,
              'selector', 's1',
              'state', 1,
              'generation', 1,
              'host', 's1._domainkey.' || p_domain,
              'txt', 'v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA',
              'private_key', 'MUST-NEVER-BE-PERSISTED'
            )
          )
        );
      END $$;
    `)

    const sqlClient = {
      query: async (text, params = []) => {
        const res = await db.query(text, params, { rowMode: 'array' })
        return res.rows
      },
      execScript: async (script) => {
        const sanitized = script.replace(
          /anydb\.invoke\('[^']*'\)/g,
          'anydb.invoke()'
        )
        await db.exec(sanitized)
      },
      close: () => db.close()
    }
    return { db, sqlClient, certSqlFiles }
  }

describe('EM1_09 ops/tool/mail/import.js', () => {
  test('dry-run builds complete cert and mail orchestration plan without disk mutation or secret leakage', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mail-import-dry-')),
      credPath = join(dir, 'smtp-cred.nt'),
      { sites, configRead } = makeSiteFixtures()
    try {
      const summary = await mailImportRun(
          {
            dryRun: true,
            credFile: credPath,
            sqlDir: CERT_SQL_DIR,
            adminUrl: 'https://admin.example.test',
            apiToken: 'ADMIN-TOKEN-SECRET',
            alertUrl: 'https://alert.example.test/hook',
            buildWorkerPreview: true
          },
          {
            sitesLoad: async () => sites,
            configRead,
            workerBundleBuild: async () => ['code', 4, 'b2s=']
          }
        ),
        formatted = formatImportSummary(summary),
        serialized = JSON.stringify(summary)

      expect(summary.dryRun).toBe(true)
      expect(summary.credFile.action).toBe('create')
      expect(summary.credFile.mode).toBe('0600')
      await expect(stat(credPath)).rejects.toThrow()

      expect(summary.cert.hosts).toEqual(MAIL_CERT_HOST_LI)
      expect(summary.cert.accounts).toEqual([
        ['huawei', 'dns', 'mail-huawei-owner'],
        ['aliyun', 'esa', 'mail-aliyun-owner']
      ])
      expect(summary.cert.cronName).toBe('cert-scan')
      expect(summary.cert.pushKind).toBe(3)
      expect(summary.cert.workerBundles).toEqual([
        'cert/scan',
        'cert/push',
        'cert/alert'
      ])
      expect(summary.mailSteps.map((s) => s.name)).toEqual([
        'enable_service',
        'bind_domain',
        'upsert_quota_group',
        'add_forward_dest',
        'set_route_exact',
        'set_route_catch_all',
        'verify_domain',
        'upsert_smtp_account'
      ])
      expect(summary.mailSteps.map((s) => s.sql)).toEqual([
        'SELECT anydb.mail_enable()',
        'SELECT anydb.mail_domain_bind($1, $2, $3)',
        'SELECT anydb.mail_quota_group_set($1, $2, $3, $4)',
        'SELECT anydb.mail_forward_dest_set($1, pre_verified => $2)',
        'SELECT anydb.mail_route_set($1, $2, $3, $4, $5, $6)',
        'SELECT anydb.mail_route_set($1, $2, $3, $4, $5, $6)',
        'SELECT anydb.mail_domain_verify($1)',
        'SELECT anydb.mail_account_set($1, $2, $3, $4, $5, $6)'
      ])
      expect(summary.mailSteps[2].params).toEqual([
        'anydb-default',
        10000,
        200,
        10000
      ])
      expect(summary.mailSteps[4].params).toEqual([
        'anydb.run',
        10,
        'exact',
        'i',
        'forward',
        'idever@googlegroups.com'
      ])
      expect(summary.mailSteps[5].params).toEqual([
        'anydb.run',
        999,
        'catch_all',
        '*',
        'forward',
        'idever@googlegroups.com'
      ])
      expect(summary.mailSteps[7].params[2]).toBe('<redacted>')

      for (const secret of [
        FAKE_AK,
        FAKE_SK,
        'TEST-ALIYUN-AK-SECRET',
        'TEST-ALIYUN-SK-SECRET',
        'ADMIN-TOKEN-SECRET'
      ]) {
        expect(formatted).not.toContain(secret)
        expect(serialized).not.toContain(secret)
      }
      const maskedHuawei = maskCertAccount([
          'huawei',
          'dns',
          'mail-huawei-owner'
        ]),
        maskedAliyun = maskCertAccount(['aliyun', 'esa', 'mail-aliyun-owner'])
      expect(formatted).toContain(
        'cert_accounts: ' + maskedHuawei + ', ' + maskedAliyun
      )
      expect(formatted).not.toContain('mail-huawei-owner')
      expect(formatted).not.toContain('mail-aliyun-owner')
      expect(maskedHuawei).toMatch(/^huawei\/dns#[0-9a-f]{8}$/)
      expect(maskedAliyun).toMatch(/^aliyun\/esa#[0-9a-f]{8}$/)
      expect(maskCertAccount(['huawei', 'dns', 'user@example.org'])).toMatch(
        /^huawei\/dns#[0-9a-f]{8}$/
      )
      expect(maskCertAccount(['aliyun', 'esa', '+8613800138000'])).toMatch(
        /^aliyun\/esa#[0-9a-f]{8}$/
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('live import creates 0600 credential file, populates cert & mail tables, and is idempotent on rerun', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mail-import-live-')),
      credPath = join(dir, 'nested/smtp-cred.nt'),
      { sites, configRead } = makeSiteFixtures(),
      { db, sqlClient, certSqlFiles } = await pgliteClientCreate(),
      deployedBundles = []

    try {
      const first = await mailImportRun(
          {
            dryRun: false,
            credFile: credPath,
            sqlDir: CERT_SQL_DIR,
            adminUrl: 'https://admin.example.test',
            apiToken: 'SECRET-DEPLOY-TOKEN',
            alertUrl: 'https://alert.example.test/hook'
          },
          {
            sitesLoad: async () => sites,
            configRead,
            sqlFileLi: certSqlFiles,
            sqlClient,
            workerBundleBuild: async () => ['code', 4, 'b2s='],
            deployPost: async (_url, _token, req) => {
              deployedBundles.push(req.manifest.name)
              return { ok: true }
            }
          }
        ),
        credStat = await stat(credPath),
        credText1 = await readFile(credPath, 'utf8'),
        passMatch = /^password:\s*(.+)$/m.exec(credText1),
        pass1 = passMatch?.[1]

      expect(first.credFile.action).toBe('create')
      expect(credStat.mode & 0o777).toBe(0o600)
      expect(pass1).toBeTruthy()
      expect(pass1.length).toBeGreaterThanOrEqual(32)
      expect(credText1).toContain('account: i@anydb.run')
      expect(credText1).toContain('smtp_host: smtp.anydb.run')

      const firstOut = formatImportSummary(first)
      expect(firstOut).not.toContain(pass1)
      expect(firstOut).not.toContain(FAKE_AK)
      expect(firstOut).not.toContain(FAKE_SK)
      expect(firstOut).not.toContain('mail-huawei-owner')
      expect(firstOut).not.toContain('mail-aliyun-owner')
      expect(JSON.stringify(first)).not.toContain(pass1)
      expect(deployedBundles).toEqual(['cert/scan', 'cert/push', 'cert/alert'])

      const certDomains = await sqlClient.query(
        'SELECT domain FROM cert.domain ORDER BY domain'
      )
      for (const host of MAIL_CERT_HOST_LI) {
        expect(certDomains.map(([d]) => d)).toContain(host)
      }

      const pushRows = await sqlClient.query(
        `SELECT d.domain, t.kind, t.endpoint
         FROM cert.push_target t
         JOIN cert.domain d ON d.id = t.domain_id
         ORDER BY d.domain`
      )
      expect(pushRows).toEqual(
        MAIL_CERT_HOST_LI.slice()
          .sort()
          .map((host) => [host, 3, 'anydb'])
      )

      const cronRows = await sqlClient.query(
        'SELECT jobname, schedule, command FROM cron.job'
      )
      expect(cronRows).toEqual([
        ['cert-scan', '* * * * *', 'worker:///cert/scan']
      ])

      expect(
        await sqlClient.query(
          'SELECT domain_norm, bind_mode, quota_group, recv_verify_state, recv_gate_ok, send_verify_state, send_gate_ok FROM anydb.mail_domain'
        )
      ).toEqual([['anydb.run', 3, 'anydb-default', 1, true, 1, true]])
      expect(
        await sqlClient.query(
          'SELECT group_name, daily_send_limit::int, burst_per_min, daily_forward_limit::int FROM anydb.mail_quota_group'
        )
      ).toEqual([['anydb-default', 10000, 200, 10000]])
      expect(
        await sqlClient.query(
          'SELECT email, pre_verified FROM anydb.mail_forward_dest'
        )
      ).toEqual([['idever@googlegroups.com', true]])
      expect(
        await sqlClient.query(
          'SELECT domain, priority, match_kind, pattern, action, target FROM anydb.mail_route ORDER BY priority'
        )
      ).toEqual([
        ['anydb.run', 10, 'exact', 'i', 'forward', 'idever@googlegroups.com'],
        [
          'anydb.run',
          999,
          'catch_all',
          '*',
          'forward',
          'idever@googlegroups.com'
        ]
      ])
      expect(
        await sqlClient.query(
          'SELECT domain, local_part, send_enabled, recv_enabled, enabled FROM anydb.mail_account'
        )
      ).toEqual([['anydb.run', 'i', true, false, true]])

      // Simulate permission drift before second idempotent run.
      await chmod(credPath, 0o644)
      const second = await mailImportRun(
          {
            dryRun: false,
            credFile: credPath,
            sqlDir: CERT_SQL_DIR,
            skipWorkerDeploy: true
          },
          {
            sitesLoad: async () => sites,
            configRead,
            sqlFileLi: certSqlFiles,
            sqlClient
          }
        ),
        credText2 = await readFile(credPath, 'utf8'),
        credStat2 = await stat(credPath)

      expect(second.credFile.action).toBe('reuse')
      expect(second.verifyDomain.status).toBe('already_verified')
      expect(second.verifyDomain.skipped).toBe(true)
      expect(credText2).toBe(credText1)
      expect(credStat2.mode & 0o777).toBe(0o600)
      expect(
        await sqlClient.query(
          'SELECT verify_calls FROM anydb.mail_domain WHERE domain_norm = $1',
          ['anydb.run']
        )
      ).toEqual([[1]])
      expect(
        await sqlClient.query('SELECT count(*)::int FROM anydb.mail_domain')
      ).toEqual([[1]])
      expect(
        await sqlClient.query('SELECT count(*)::int FROM anydb.mail_route')
      ).toEqual([[2]])
      expect(
        await sqlClient.query('SELECT count(*)::int FROM anydb.mail_account')
      ).toEqual([[1]])
      expect(
        await sqlClient.query('SELECT count(*)::int FROM cert.push_target')
      ).toEqual([[MAIL_CERT_HOST_LI.length]])
    } finally {
      await db.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('credential manager rejects symlinks and CLI parser validates flags cleanly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mail-import-sec-')),
      realFile = join(dir, 'real.nt'),
      linkFile = join(dir, 'link.nt')
    try {
      await writeFile(realFile, 'password: existing-secret-value\n', {
        mode: 0o600
      })
      await symlink(realFile, linkFile)
      await expect(ensureSmtpCredFile(linkFile)).rejects.toThrow('symlink')

      const parsed = parseImportArgs([
        '--dry-run',
        '--zone',
        'anydb.run',
        '--cred-file',
        realFile,
        '--daily-send-limit',
        '5000',
        '--burst-per-min',
        '100',
        '--daily-forward-limit',
        '20000',
        '--admin-url',
        'https://admin.example.test',
        '--api-token',
        'API-TOK',
        '--dkim-out',
        join(dir, 'dkim-out.json'),
        '--include-warmup'
      ])
      expect(parsed.dryRun).toBe(true)
      expect(parsed.zone).toBe('anydb.run')
      expect(parsed.credFile).toBe(realFile)
      expect(parsed.dailySendLimit).toBe(5000)
      expect(parsed.burstPerMin).toBe(100)
      expect(parsed.dailyForwardLimit).toBe(20000)
      expect(parsed.adminUrl).toBe('https://admin.example.test')
      expect(parsed.apiToken).toBe('API-TOK')
      expect(parsed.dkimOut).toBe(join(dir, 'dkim-out.json'))
      expect(parsed.includeWarmup).toBe(true)

      const envFallback = parseImportArgs([], {
        ANYDB_ADMIN_URL: 'https://env-admin.example.test',
        ANYDB_API_TOKEN: 'ENV-API-TOK'
      })
      expect(envFallback.adminUrl).toBe('https://env-admin.example.test')
      expect(envFallback.apiToken).toBe('ENV-API-TOK')

      const envFile = parseImportArgs([], {
        ANYDB_ADMIN_URL: 'https://env-admin.example.test',
        ANYDB_API_TOKEN_FILE: '/run/secrets/anydb-api-token'
      })
      expect(envFile.apiTokenFile).toBe('/run/secrets/anydb-api-token')

      const { sites, configRead } = makeSiteFixtures()
      await expect(
        mailImportRun(
          {
            dryRun: true,
            zone: 'anydb.run',
            account: 'i@other.example',
            credFile: realFile,
            sqlDir: CERT_SQL_DIR
          },
          { sitesLoad: async () => sites, configRead }
        )
      ).rejects.toThrow('must match zone')

      await expect(
        mailImportRun(
          {
            dryRun: true,
            credFile: realFile,
            sqlDir: CERT_SQL_DIR,
            adminUrl: 'https://admin.example.test',
            alertUrl: 'https://alert.example.test/hook'
          },
          { sitesLoad: async () => sites, configRead }
        )
      ).rejects.toThrow('--api-token')

      await expect(
        mailImportRun(
          {
            dryRun: true,
            credFile: realFile,
            sqlDir: CERT_SQL_DIR,
            adminUrl: 'https://admin.example.test',
            apiToken: 'ADMIN-TOKEN-SECRET'
          },
          { sitesLoad: async () => sites, configRead }
        )
      ).rejects.toThrow('--alert-url')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('handles unverified SQLSTATE 54000 cooldown non-fatally and fails closed on other SQL errors', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mail-import-54000-')),
      credPath = join(dir, 'smtp-cred.nt'),
      { sites, configRead } = makeSiteFixtures(),
      { db, sqlClient, certSqlFiles } = await pgliteClientCreate()
    try {
      // Simulate an unverified domain whose manual verify hit the 60s cooldown (SQLSTATE 54000).
      await db.exec(`
        CREATE OR REPLACE FUNCTION anydb.mail_domain_verify(p_domain text)
        RETURNS jsonb LANGUAGE plpgsql AS $$
        BEGIN
          RAISE EXCEPTION 'manual DNS refresh cooldown active (45000ms remaining)' USING ERRCODE = '54000';
        END $$;
      `)
      const res = await mailImportRun(
        {
          dryRun: false,
          credFile: credPath,
          sqlDir: CERT_SQL_DIR,
          skipWorkerDeploy: true
        },
        {
          sitesLoad: async () => sites,
          configRead,
          sqlFileLi: certSqlFiles,
          sqlClient
        }
      )
      expect(res.verifyDomain.status).toBe('cooldown')
      expect(res.verifyDomain.skipped).toBe(true)
      expect(res.verifyDomain.sqlstate).toBe('54000')
      expect(res.verifyDomain.cooldownMs).toBe(45000)
      expect(formatImportSummary(res)).toContain('verify_domain: cooldown')
      expect(
        await sqlClient.query(
          'SELECT domain, local_part, enabled FROM anydb.mail_account'
        )
      ).toEqual([['anydb.run', 'i', true]])

      // Non-54000 SQL errors must remain fail-closed.
      await db.exec(`
        CREATE OR REPLACE FUNCTION anydb.mail_domain_verify(p_domain text)
        RETURNS jsonb LANGUAGE plpgsql AS $$
        BEGIN
          RAISE EXCEPTION 'permission denied for mail domain' USING ERRCODE = '42501';
        END $$;
      `)
      await expect(
        mailImportRun(
          {
            dryRun: false,
            credFile: credPath,
            sqlDir: CERT_SQL_DIR,
            skipWorkerDeploy: true
          },
          {
            sitesLoad: async () => sites,
            configRead,
            sqlFileLi: certSqlFiles,
            sqlClient
          }
        )
      ).rejects.toThrow('permission denied')
    } finally {
      await db.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('calls anydb.mail_dkim_ensure between mail_domain_bind and mail_domain_verify and writes sanitized 0600 JSON', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mail-import-dkim-')),
      credPath = join(dir, 'smtp-cred.nt'),
      dkimOutPath = join(dir, 'dkim-public.json'),
      symlinkOutPath = join(dir, 'dkim-link.json'),
      dummyTarget = join(dir, 'dummy.json'),
      { sites, configRead } = makeSiteFixtures(),
      { db, sqlClient, certSqlFiles } = await pgliteClientCreate(),
      events = [],
      fetchCalls = [],
      originalFetch = globalThis.fetch

    globalThis.fetch = (...args) => {
      fetchCalls.push(String(args[0]))
      return Promise.reject(Error('unexpected HTTP call'))
    }

    const wrappedSqlClient = {
      execScript: (script) => sqlClient.execScript(script),
      query: async (text, params = []) => {
        if (text.includes('anydb.mail_domain_bind(')) {
          events.push('sql:mail_domain_bind')
        }
        if (text.includes('anydb.mail_dkim_ensure(')) {
          events.push('sql:mail_dkim_ensure')
        }
        if (text.includes('anydb.mail_domain_verify(')) {
          events.push('sql:mail_domain_verify')
        }
        return sqlClient.query(text, params)
      }
    }

    try {
      await writeFile(dummyTarget, '{}', { mode: 0o600 })
      await symlink(dummyTarget, symlinkOutPath)
      await expect(
        mailImportRun(
          {
            dryRun: true,
            credFile: credPath,
            sqlDir: CERT_SQL_DIR,
            dkimOut: symlinkOutPath
          },
          { sitesLoad: async () => sites, configRead }
        )
      ).rejects.toThrow('symlink')

      const dryRes = await mailImportRun(
        {
          dryRun: true,
          credFile: credPath,
          sqlDir: CERT_SQL_DIR,
          dkimOut: dkimOutPath
        },
        { sitesLoad: async () => sites, configRead }
      )
      expect(dryRes.dkim.status).toBe('planned')
      expect(dryRes.dkim.slots).toEqual([])
      expect(fetchCalls).toEqual([])
      await expect(readFile(dkimOutPath, 'utf8')).rejects.toThrow()

      const liveRes = await mailImportRun(
        {
          dryRun: false,
          credFile: credPath,
          sqlDir: CERT_SQL_DIR,
          skipWorkerDeploy: true,
          dkimOut: dkimOutPath
        },
        {
          sitesLoad: async () => sites,
          configRead,
          sqlFileLi: certSqlFiles,
          sqlClient: wrappedSqlClient
        }
      )

      expect(events).toEqual([
        'sql:mail_domain_bind',
        'sql:mail_dkim_ensure',
        'sql:mail_domain_verify'
      ])
      expect(fetchCalls).toEqual([])
      expect(liveRes.dkim.status).toBe('ensured')
      expect(liveRes.dkim.created).toBe(true)
      expect(liveRes.dkim.slots).toEqual([
        {
          slot: 0,
          selector: 's1',
          state: 1,
          generation: 1,
          host: 's1._domainkey.anydb.run',
          txt: 'v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA'
        }
      ])

      const outStat = await stat(dkimOutPath)
      expect(outStat.mode & 0o777).toBe(0o600)
      const writtenText = await readFile(dkimOutPath, 'utf8'),
        writtenJson = JSON.parse(writtenText)
      expect(writtenText).not.toContain('MUST-NEVER-BE-PERSISTED')
      expect(writtenText).not.toContain('enc_secret')
      expect(writtenText).not.toContain('private_key')
      expect(writtenJson.ok).toBe(true)
      expect(writtenJson.domain).toBe('anydb.run')
      expect(writtenJson.slots).toHaveLength(1)
      expect(writtenJson.slots[0].selector).toBe('s1')

      const summaryText = formatImportSummary(liveRes)
      expect(summaryText).toContain('dkim_ensure: ensured created=true slots=1')
      expect(summaryText).toContain(
        'dkim_slot: s1 host=s1._domainkey.anydb.run txt=v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA'
      )
    } finally {
      globalThis.fetch = originalFetch
      await db.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('prepares clean /etc/anydb/mail directory with 0750 root:anydb permissions, enforces 0600 token files, and warns on CLI tokens', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mail-import-dirperm-')),
      fakeEtc = join(dir, 'etc'),
      fakeMailDir = join(fakeEtc, 'anydb/mail'),
      credPath = join(fakeMailDir, 'smtp-cred.nt'),
      tokenFile = join(dir, 'api-token.tok'),
      badModeTokenFile = join(dir, 'bad-mode.tok'),
      chownCalls = [],
      warnings = [],
      { sites, configRead } = makeSiteFixtures()
    try {
      await ensureSmtpCredFile(credPath, {
        groupGid: 199,
        canChown: true,
        chownFn: async (target, uid, gid) => {
          chownCalls.push([target, uid, gid])
        }
      })
      const parentStat = await stat(join(fakeEtc, 'anydb')),
        mailDirStat = await stat(fakeMailDir),
        credStat = await stat(credPath)
      expect(parentStat.mode & 0o777).toBe(0o750)
      expect(mailDirStat.mode & 0o777).toBe(0o750)
      expect(credStat.mode & 0o777).toBe(0o600)
      expect(chownCalls).toEqual([
        [join(fakeEtc, 'anydb'), -1, 199],
        [fakeMailDir, -1, 199]
      ])

      await writeFile(tokenFile, 'SECRET-FILE-TOK\n', { mode: 0o600 })
      await writeFile(badModeTokenFile, 'BAD-MODE-TOK\n', { mode: 0o644 })
      await chmod(badModeTokenFile, 0o644)

      parseImportArgs(['--api-token', 'CLI-API'], {}, (msg) =>
        warnings.push(msg)
      )
      expect(warnings.length).toBe(1)

      await expect(
        mailImportRun(
          {
            dryRun: true,
            credFile: credPath,
            sqlDir: CERT_SQL_DIR,
            apiTokenFile: badModeTokenFile
          },
          { sitesLoad: async () => sites, configRead }
        )
      ).rejects.toThrow('expected 0600')

      const okDry = await mailImportRun(
        {
          dryRun: true,
          credFile: credPath,
          sqlDir: CERT_SQL_DIR,
          apiTokenFile: tokenFile
        },
        { sitesLoad: async () => sites, configRead }
      )
      expect(okDry.dkim.status).toBe('planned')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('ensureSmtpCredFile rejects account/smtp_host mismatch or missing fields on reuse, and parseImportArgs/mailImportRun reject invalid tenantId', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mail-import-credcheck-')),
      credPath = join(dir, 'smtp-cred.nt'),
      missingFieldsPath = join(dir, 'missing-fields.nt'),
      { sites, configRead } = makeSiteFixtures()
    try {
      await writeFile(
        credPath,
        [
          'account: i@anydb.run',
          'smtp_host: smtp.anydb.run',
          'password: unit-test-password-value',
          ''
        ].join('\n'),
        { mode: 0o600 }
      )

      const reused = await ensureSmtpCredFile(credPath, {
        account: 'I@AnyDB.Run',
        host: 'SMTP.AnyDB.Run.',
        dryRun: true
      })
      expect(reused.action).toBe('reuse')
      expect(reused.password).toBe('unit-test-password-value')

      await expect(
        ensureSmtpCredFile(credPath, {
          account: 'other@anydb.run',
          host: 'smtp.anydb.run',
          dryRun: true
        })
      ).rejects.toThrow('account')

      await expect(
        ensureSmtpCredFile(credPath, {
          account: 'i@anydb.run',
          host: 'smtp.other.test',
          dryRun: true
        })
      ).rejects.toThrow('smtp_host')

      await writeFile(
        missingFieldsPath,
        'password: unit-test-password-value\n',
        { mode: 0o600 }
      )
      await expect(
        ensureSmtpCredFile(missingFieldsPath, {
          account: 'i@anydb.run',
          host: 'smtp.anydb.run',
          dryRun: true
        })
      ).rejects.toThrow('Missing account entry')

      for (const badArg of ['0', '-1', '1.5', 'abc', '9007199254740992']) {
        expect(() => parseImportArgs(['--tenant-id', badArg], {})).toThrow(
          'Invalid --tenant-id / ANYDB_TENANT_ID'
        )
      }
      for (const badEnv of ['', '0', '-2', '1.5', 'abc', '9007199254740993']) {
        expect(() => parseImportArgs([], { ANYDB_TENANT_ID: badEnv })).toThrow(
          'Invalid --tenant-id / ANYDB_TENANT_ID'
        )
      }
      expect(parseImportArgs(['--tenant-id', '7'], {}).tenantId).toBe(7)
      expect(parseImportArgs([], { ANYDB_TENANT_ID: '42' }).tenantId).toBe(42)
      expect(
        parseImportArgs(['--tenant-id', '3'], { ANYDB_TENANT_ID: 'bad' })
          .tenantId
      ).toBe(3)

      for (const badTenantId of [0, -1, 1.5, Number.NaN, 9007199254740992]) {
        await expect(
          mailImportRun(
            {
              dryRun: true,
              credFile: credPath,
              sqlDir: CERT_SQL_DIR,
              tenantId: badTenantId
            },
            { sitesLoad: async () => sites, configRead }
          )
        ).rejects.toThrow('Invalid tenantId')
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
