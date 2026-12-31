import { describe, expect, test } from 'bun:test'
import {
  chmod,
  copyFile,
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
import { dirname, join } from 'node:path'
import write from '@3-/write'
import {
  ANYDB_DEFAULT_MAIL_ADMIN_PORT,
  ANYDB_DEFAULT_MAIL_ADMIN_UDS,
  anydbMailNodeNtBuild,
  anydbNodeNtBuild
} from '../nix/lib/anydb.js'
import { anydbMailNtBuild } from '../nix/lib/anydbMail.js'
import {
  DKIM_SECRET_FILE,
  anydbDkimNtBuild,
  anydbDkimNtValidate,
  anydbMailIpNtBuild,
  anydbMailIpNtValidate,
  dkimKeyringEnsure,
  mailPlanLoad,
  mailPlanValidate
} from '../nix/lib/anydbMailFiles.js'
import {
  OPT_MAIL_PLAN,
  OPT_SYNC_ONLY,
  hostDeployLi
} from '../nix/lib/deploy.js'
import { anydbConfSync, anydbTlsSync } from '../nix/lib/sync.js'

const SAMPLE_SRS =
    'a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0fedcba9876543210',
  SAMPLE_DKIM_V1_UPPER =
    '11223344556677889900AABBCCDDEEFF00112233445566778899AABBCCDDEEFF',
  SAMPLE_DKIM_V1 = SAMPLE_DKIM_V1_UPPER.toLowerCase(),
  SAMPLE_DKIM_V2 = 'ab'.repeat(32),
  makeSampleMailNt = ({ bucketResourceId = 1 } = {}) =>
    anydbMailNtBuild({
      hostname: 'mx1.example.test',
      portLi: [25, 465, 587],
      srsSecret: SAMPLE_SRS,
      bucketResourceId
    }),
  makeSampleIpNt = ({ enableNdppd = true, iface = 'eth0' } = {}) =>
    anydbMailIpNtBuild({
      hostName: 'mx1.example.test',
      weight: 100,
      poolLi: ['default', 'tx'],
      ipv4Li: ['192.0.2.10'],
      ipv6PrefixLi: [
        {
          prefix: '2001:db8:1::',
          prefixLen: 64,
          iface,
          ip6ArpaDelegated: true,
          enableNdppd
        }
      ]
    }),
  makeSampleDkimNt = () => anydbDkimNtBuild({ v1: SAMPLE_DKIM_V1_UPPER }),
  setupPlanFixture = async (dir, vpsConfSource) => {
    const copy = async (file, to = file) => {
        const dest = join(dir, to)
        await mkdir(dirname(dest), { recursive: true })
        await copyFile(join(import.meta.dirname, '..', file), dest)
      },
      put = (file, text) => write(join(dir, file), text),
      fail = '()=>{ throw Error("unexpected I/O") }'
    for (const name of [
      'anydb',
      'anydbMail',
      'anydbMailFiles',
      'anydbPki',
      'anydbSrvConfig',
      'gen',
      'disk/plan',
      'disk/rsync',
      'hash',
      'path',
      'sync'
    ]) {
      await copy('nix/lib/' + name + '.js')
    }
    await copy('nix/soft/anydb/srv-config.sh')
    for (const file of [
      'lib/host/flat.js',
      'lib/nix/SOFT.js',
      'lib/nix/DISK.js',
      'lib/crypto/utf8.js',
      'lib/acme/b64.js',
      'lib/acme/derEncode.js'
    ]) {
      await copy(file, 'node_modules/' + file)
    }
    for (const pkg of ['@1-/read', '@3-/write']) {
      put('node_modules/' + pkg + '/index.js', 'export default ' + fail)
    }
    put(
      'node_modules/conf/HOST.js',
      `
      export const ANYDB_NET = {
        rpc_port: 9000,
        compact_port: 9050,
        ec_k: 1,
        ec_m: 0,
        use_public_ip: true
      }
      export default [
        ['srv1', '192.0.2.1', 24, '', '2001:db8:100::1', 64, '', 1, 1, 22],
        ['srvmail', '192.0.2.2', 24, '', '2001:db8:100::2', 64, '', 1, 1, 22],
        ['compact1', '192.0.2.3', 24, '', '2001:db8:100::3', 64, '', 1, 1, 22],
        ['mail1', '192.0.2.4', 24, '', '2001:db8:100::4', 64, '', 1, 1, 22]
      ]`
    )
    put(
      'node_modules/conf/os/SYS.js',
      'export const DNS_V4_LI=[],DNS_V6_LI=[],LOCALE="",NTP_NTS_LI=[],TIMEZONE=""'
    )
    put(
      'node_modules/conf/os/REPO.js',
      'export const NVIM_BRANCH="",NVIM_GIT="",TIDE_MIRROR_GIT=""'
    )
    put('node_modules/conf/net/easytier.js', 'export default []')
    put(
      'node_modules/lib/net/easytier.js',
      'export const CFG_CIDR_PREFIX=2,ET_IP=1,etNodeLi=()=>[],etMeshCidr=()=>"",etNodeByName=()=>null,etTomlBuild=()=>""'
    )
    put('node_modules/lib/zx.js', 'export default ' + fail)
    put(
      'nix/lib/host.js',
      'export const hostMeshIp=()=>"",hostGenObjLi=' + fail
    )
    put(
      'nix/lib/ssh.js',
      'export const sshBash=' +
        fail +
        ',keyEnsure=sshBash,scpPut=sshBash,sshHostBracket=sshBash,sshOptLi=sshBash'
    )
    put('conf/vps/fixture.js', vpsConfSource)
  }

describe('dkim.nt builder, validator, and keyring persistence', () => {
  test('builds and validates deterministic dkim.nt from object, array, and Map without leaking keys', () => {
    const fromObj = anydbDkimNtBuild({
      key_2: SAMPLE_DKIM_V2,
      v1: SAMPLE_DKIM_V1_UPPER
    })
    expect(fromObj).toContain('v1: ' + SAMPLE_DKIM_V1 + '\n')
    expect(fromObj).toContain('v2: ' + SAMPLE_DKIM_V2 + '\n')
    expect(fromObj.indexOf('v1:') < fromObj.indexOf('v2:')).toBe(true)

    const fromArr = anydbDkimNtBuild([
      [2, SAMPLE_DKIM_V2],
      [1, SAMPLE_DKIM_V1]
    ])
    expect(fromArr).toBe(fromObj)

    const fromMap = anydbDkimNtBuild(
      new Map([
        [1, SAMPLE_DKIM_V1],
        [2, SAMPLE_DKIM_V2]
      ])
    )
    expect(fromMap).toBe(fromObj)

    const summary = anydbDkimNtValidate(
      '# comment line\n\nv1: ' +
        SAMPLE_DKIM_V1 +
        '\nkey_3: ' +
        SAMPLE_DKIM_V2 +
        '\n'
    )
    expect(summary).toEqual({
      ok: true,
      activeVer: 3,
      versions: [1, 3],
      count: 2
    })
    expect(JSON.stringify(summary)).not.toContain(SAMPLE_DKIM_V1)
    expect(JSON.stringify(summary)).not.toContain(SAMPLE_DKIM_V2)
  })

  test('rejects invalid dkim.nt entries and all-zero keys without echoing secrets', () => {
    const allZero = '0'.repeat(64),
      badHex = 'z'.repeat(64)

    for (const badInput of [
      {},
      [],
      'not-a-keyring',
      { v0: SAMPLE_DKIM_V1 },
      { v1: SAMPLE_DKIM_V1, key_1: SAMPLE_DKIM_V2 },
      { v1: allZero },
      { v1: '0x' + SAMPLE_DKIM_V1 },
      { v1: SAMPLE_DKIM_V1.slice(0, 62) },
      { foo1: SAMPLE_DKIM_V1 },
      [[4294967296, SAMPLE_DKIM_V1]]
    ]) {
      let caught = null
      try {
        anydbDkimNtBuild(badInput)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeTruthy()
      expect(caught.message).not.toContain(SAMPLE_DKIM_V1)
      expect(caught.message).not.toContain(allZero)
    }

    for (const badText of [
      '',
      '# only comment\n',
      'v1 ' + SAMPLE_DKIM_V1 + '\n',
      'bad_1: ' + SAMPLE_DKIM_V1 + '\n',
      'v0: ' + SAMPLE_DKIM_V1 + '\n',
      'v1: ' + SAMPLE_DKIM_V1 + '\nkey_1: ' + SAMPLE_DKIM_V2 + '\n',
      'v1: ' + allZero + '\n',
      'v1: ' + badHex + '\n',
      'v1: ' + SAMPLE_DKIM_V1 + '\0\n',
      'v1: ' + SAMPLE_DKIM_V1 + '\x07\n'
    ]) {
      let caught = null
      try {
        anydbDkimNtValidate(badText)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeTruthy()
      expect(caught.message).not.toContain(SAMPLE_DKIM_V1)
      expect(caught.message).not.toContain(allZero)
      expect(caught.message).not.toContain(badHex)
    }
  })

  test('dkimKeyringEnsure enforces 0700/0600, O_NOFOLLOW, env override, reuse, and concurrency', async () => {
    const root = await mkdtemp(join(tmpdir(), 'anydb-dkim-'))
    try {
      // Env override does not touch disk.
      const envDir = join(root, 'env-secret'),
        envRes = await dkimKeyringEnsure({
          secretDir: envDir,
          envKey: SAMPLE_DKIM_V1_UPPER,
          activeVer: 2
        })
      expect(envRes.source).toBe('env')
      expect(envRes.created).toBe(false)
      expect(envRes.path).toBeNull()
      expect(envRes.nt).toContain('v2: ' + SAMPLE_DKIM_V1 + '\n')
      await expect(lstat(envDir)).rejects.toThrow()

      // Concurrent creation persists a single 0600 key inside 0700 dir.
      const raceDir = join(root, 'race'),
        results = await Promise.all(
          Array.from({ length: 6 }, () =>
            dkimKeyringEnsure({ secretDir: raceDir })
          )
        )
      expect(new Set(results.map((r) => r.key)).size).toBe(1)
      expect(results.filter((r) => r.created)).toHaveLength(1)
      expect(results.filter((r) => r.source === 'file')).toHaveLength(5)
      const keyPath = join(raceDir, DKIM_SECRET_FILE)
      expect((await lstat(raceDir)).mode & 0o777).toBe(0o700)
      expect((await lstat(keyPath)).mode & 0o777).toBe(0o600)
      expect((await readFile(keyPath, 'utf8')).trim()).toBe(results[0].key)
      expect(await readdir(raceDir)).toEqual([DKIM_SECRET_FILE])

      // Symlink file rejected.
      const symFileDir = join(root, 'sym-file'),
        target = join(root, 'target.hex')
      await mkdir(symFileDir, { mode: 0o700 })
      await writeFile(target, SAMPLE_DKIM_V1 + '\n', { mode: 0o600 })
      await symlink(target, join(symFileDir, DKIM_SECRET_FILE))
      await expect(
        dkimKeyringEnsure({ secretDir: symFileDir })
      ).rejects.toThrow('symlink')

      // Symlink directory rejected.
      const realDir = join(root, 'real-dir'),
        symDir = join(root, 'sym-dir')
      await mkdir(realDir, { mode: 0o700 })
      await symlink(realDir, symDir)
      await expect(dkimKeyringEnsure({ secretDir: symDir })).rejects.toThrow(
        'Refusing symlink DKIM secret directory'
      )

      // Insecure file/dir permissions rejected.
      const permDir = join(root, 'perm-dir'),
        permFile = join(permDir, DKIM_SECRET_FILE)
      await mkdir(permDir, { mode: 0o700 })
      await writeFile(permFile, SAMPLE_DKIM_V1 + '\n', { mode: 0o600 })
      for (const badMode of [0o640, 0o644, 0o604]) {
        await chmod(permFile, badMode)
        await expect(dkimKeyringEnsure({ secretDir: permDir })).rejects.toThrow(
          'insecure permissions'
        )
      }
      await chmod(permFile, 0o600)
      await chmod(permDir, 0o755)
      await expect(dkimKeyringEnsure({ secretDir: permDir })).rejects.toThrow(
        'Refusing insecure permissions on DKIM secret directory'
      )

      // All-zero persisted key rejected without echoing content.
      const badDir = join(root, 'zero-dir'),
        badFile = join(badDir, DKIM_SECRET_FILE),
        allZero = '0'.repeat(64)
      await mkdir(badDir, { mode: 0o700 })
      await writeFile(badFile, allZero + '\n', { mode: 0o600 })
      let caught = null
      try {
        await dkimKeyringEnsure({ secretDir: badDir })
      } catch (err) {
        caught = err
      }
      expect(caught).toBeTruthy()
      expect(caught.message).not.toContain(allZero)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('ip.nt builder and validator', () => {
  test('renders multi-line NestedText matching route/src/config.rs and ipv6-freebind.nix', () => {
    const text = anydbMailIpNtBuild({
      hostName: 'mx1.example.test',
      weight: 200,
      warmupStartedMs: '18446744073709551615',
      poolLi: ['default', 'bulk'],
      ipv4Li: ['192.0.2.10'],
      ipv6PrefixLi: [
        {
          prefix: '2001:db8:1',
          prefixLen: 64,
          iface: 'enp1s0',
          ip6ArpaDelegated: true,
          enableNdppd: true
        },
        {
          prefix: '2001:db8:2::',
          iface: '',
          ip6ArpaDelegated: false,
          enableNdppd: false
        }
      ]
    })

    expect(text).toContain('host_name: mx1.example.test\n')
    expect(text).toContain('weight: 200\n')
    expect(text).toContain('warmup_started_ms: 18446744073709551615\n')
    expect(text).toContain('pool_li:\n  - default\n  - bulk\n')
    expect(text).toContain('ipv4_li:\n  - 192.0.2.10\n')
    expect(text).toContain(
      'ipv6_prefix_li:\n  - prefix: 2001:db8:1\n    prefix_len: 64\n    iface: enp1s0\n    ip6_arpa_delegated: true\n    enable_ndppd: true\n'
    )

    const summary = anydbMailIpNtValidate(text)
    expect(summary).toEqual({
      ok: true,
      hostName: 'mx1.example.test',
      weight: 200,
      warmupStartedMs: '18446744073709551615',
      poolLi: ['default', 'bulk'],
      ipv4Count: 1,
      ipv6PrefixCount: 2,
      enableNdppd: true
    })
    expect(JSON.stringify(summary)).not.toContain('192.0.2.10')
    expect(JSON.stringify(summary)).not.toContain('2001:db8:')

    const v4Only = anydbMailIpNtBuild({
      hostName: 'mx2.example.test',
      poolLi: ['default'],
      ipv4Li: ['198.51.100.7']
    })
    expect(anydbMailIpNtValidate(v4Only)).toEqual({
      ok: true,
      hostName: 'mx2.example.test',
      weight: 100,
      warmupStartedMs: null,
      poolLi: ['default'],
      ipv4Count: 1,
      ipv6PrefixCount: 0,
      enableNdppd: false
    })
  })

  test('rejects wrong prefix_len, invalid iface, missing ndppd iface, and malformed ip.nt without echoing IPs', () => {
    const base = {
      hostName: 'mx1.example.test',
      poolLi: ['default']
    }
    expect(() =>
      anydbMailIpNtBuild({ ...base, ipv4Li: [], ipv6PrefixLi: [] })
    ).toThrow()
    expect(() =>
      anydbMailIpNtBuild({
        ...base,
        ipv6PrefixLi: [{ prefix: '2001:db8:1::', prefixLen: 48 }]
      })
    ).toThrow('/64')
    expect(() =>
      anydbMailIpNtBuild({
        ...base,
        ipv6PrefixLi: [{ prefix: '2001:db8:1::', prefixLen: 128 }]
      })
    ).toThrow('/64')
    expect(() =>
      anydbMailIpNtBuild({
        ...base,
        ipv6PrefixLi: [{ prefix: '2001:db8:1::/64' }]
      })
    ).toThrow()
    expect(() =>
      anydbMailIpNtBuild({
        ...base,
        ipv6PrefixLi: [{ prefix: '2001:db8:1::', enableNdppd: true, iface: '' }]
      })
    ).toThrow()
    expect(() =>
      anydbMailIpNtBuild({
        ...base,
        ipv6PrefixLi: [
          { prefix: '2001:db8:1::', enableNdppd: true, iface: 'eth0;rm' }
        ]
      })
    ).toThrow('interface name')
    expect(() =>
      anydbMailIpNtBuild({
        ...base,
        ipv6PrefixLi: [
          { prefix: '2001:db8:1::', enableNdppd: false, iface: '../bad' }
        ]
      })
    ).toThrow('interface name')

    const badIp = '999.0.2.1'
    let ipErr = null
    try {
      anydbMailIpNtBuild({ ...base, ipv4Li: [badIp] })
    } catch (err) {
      ipErr = err
    }
    expect(ipErr).toBeTruthy()
    expect(ipErr.message).not.toContain(badIp)

    const badPrefixText = [
      'host_name: mx1.example.test',
      'pool_li:',
      '  - default',
      'ipv6_prefix_li:',
      '  - prefix: 2001:db8:9::',
      '    prefix_len: 56',
      '    enable_ndppd: false'
    ].join('\n')
    expect(() => anydbMailIpNtValidate(badPrefixText)).toThrow('/64')

    for (const badText of [
      'pool_li:\n  - default\nipv4_li:\n  - 192.0.2.1\n',
      'host_name: mx1\nipv4_li:\n  - 192.0.2.1\n',
      'host_name: mx1\npool_li:\n  - default\n',
      'host_name: mx1\npool_li: [default]\nipv4_li:\n  - 192.0.2.1\n',
      'host_name: mx1\npool_li:\n  - default\nipv4_li:\n  - 192.0.2.1\nunknown: 1\n',
      'host_name: mx1\npool_li:\n  - default\nipv6_prefix_li:\n  - prefix: 2001:db8:1::\n    enable_ndppd: yes\n',
      'host_name: mx1\npool_li:\n  - default\nipv6_prefix_li:\n  - prefix: 2001:db8:1::\n    enable_ndppd: true\n',
      'host_name: mx1\npool_li:\n  - default\nipv6_prefix_li:\n  - prefix: 2001:db8:1::\n    prefix_len: 64\n    prefix_len: 64\n',
      'host_name: mx1\n\tpool_li:\n  - default\nipv4_li:\n  - 192.0.2.1\n'
    ]) {
      expect(() => anydbMailIpNtValidate(badText)).toThrow()
    }
  })
})

describe('anydbPlan, anydbConfSync, and anydbTlsSync mail integration', () => {
  test('supports mail-only and srv+mail topologies, preserves non-mail behavior, and restarts in order', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anydb-mail-plan-'))
    try {
      await setupPlanFixture(
        dir,
        `
        import {
          SOFT_ANYDB_COMPACT,
          SOFT_ANYDB_MAIL,
          SOFT_ANYDB_SRV
        } from 'lib/nix/SOFT.js'
        import { DISK_RAW_CNT, DISK_RAW_SIZE } from 'lib/nix/DISK.js'
        const disk = [[DISK_RAW_SIZE, '5G'], [DISK_RAW_CNT, 1]]
        export default [
          { name: 'srv1', disk, soft: [SOFT_ANYDB_SRV] },
          { name: 'srvmail', disk, soft: [SOFT_ANYDB_SRV, SOFT_ANYDB_MAIL] },
          { name: 'compact1', soft: [SOFT_ANYDB_COMPACT] },
          { name: 'mail1', soft: [SOFT_ANYDB_MAIL] }
        ]`
      )
      const { anydbPlan, anydbConfSync: fixtureConfSync } = await import(
          join(dir, 'nix/lib/sync.js')
        ),
        pkiDir = join(dir, 'pki'),
        mailNt = makeSampleMailNt(),
        ipNtNdppd = makeSampleIpNt({ enableNdppd: true }),
        ipNtNoNdppd = makeSampleIpNt({ enableNdppd: false }),
        dkimNt = makeSampleDkimNt()

      // Without mailPlan: mail-only omitted, srv+mail / srv / compact keep 5-tuple without isMail.
      const basePlan = await anydbPlan(
        ['srv1', 'srvmail', 'compact1', 'mail1'],
        { pkiDir }
      )
      expect(basePlan.has('mail1')).toBe(false)
      for (const hostName of ['srv1', 'srvmail', 'compact1']) {
        const entry = basePlan.get(hostName)
        expect(entry).toHaveLength(5)
        expect('isMail' in entry[4]).toBe(false)
      }

      // Plain object with undefined entry behaves as absent mailPlan.
      const undefPlan = await anydbPlan(['srv1', 'mail1'], {
        pkiDir,
        mailPlan: { mail1: undefined }
      })
      expect(undefPlan.has('mail1')).toBe(false)

      // Invalid mailPlan fails closed before any sync (including missing/0 bucket_resource_id and low-byte-zero node_id).
      for (const badEntry of [
        {
          mailNt,
          ipNt: 'host_name: mx1\npool_li:\n  - default\nipv6_prefix_li:\n  - prefix: 2001:db8:1::\n    prefix_len: 48\n',
          dkimNt
        },
        {
          mailNt:
            'enabled: true\nhostname: mx1.example.test\nport_li:\n  - 25\nsrs_secret: ' +
            SAMPLE_SRS +
            '\n',
          ipNt: ipNtNoNdppd,
          dkimNt
        },
        {
          mailNt:
            'enabled: true\nhostname: mx1.example.test\nport_li:\n  - 25\nsrs_secret: ' +
            SAMPLE_SRS +
            '\nbucket_resource_id: 0\n',
          ipNt: ipNtNoNdppd,
          dkimNt
        },
        {
          mailNt,
          ipNt: ipNtNoNdppd,
          dkimNt,
          nodeId: 256
        },
        {
          mailNt,
          ipNt: ipNtNoNdppd,
          dkimNt,
          nodeId: 100096
        },
        {
          mailNt,
          ipNt: ipNtNoNdppd,
          dkimNt,
          nodeNt: 'node_id: 200192\nworker_core_cnt: 2\n'
        }
      ]) {
        await expect(
          anydbPlan(['mail1'], {
            pkiDir,
            mailPlan: new Map([['mail1', badEntry]])
          })
        ).rejects.toThrow()
      }

      // With mailPlan: mail-only and srv+mail include mail bundle & tls.isMail while srv1/compact1 stay unchanged.
      const fullPlan = await anydbPlan(
        ['srv1', 'srvmail', 'compact1', 'mail1'],
        {
          pkiDir,
          mailPlan: {
            mail1: { mailNt, ipNt: ipNtNdppd, dkimNt },
            srvmail: { mailNt, ipNt: ipNtNdppd, dkimNt }
          }
        }
      )
      expect(fullPlan.get('srv1')).toHaveLength(5)
      expect('isMail' in fullPlan.get('srv1')[4]).toBe(false)
      expect(fullPlan.get('compact1')).toHaveLength(5)
      expect('isMail' in fullPlan.get('compact1')[4]).toBe(false)

      const mailOnlyEntry = fullPlan.get('mail1')
      expect(mailOnlyEntry).toHaveLength(6)
      expect(mailOnlyEntry[1]).toBeNull()
      expect(mailOnlyEntry[2]).toBeNull()
      expect(mailOnlyEntry[3]).toBeNull()
      expect(mailOnlyEntry[4].isSrv).toBe(false)
      expect(mailOnlyEntry[4].isCompact).toBe(false)
      expect(mailOnlyEntry[4].isMail).toBe(true)
      expect(mailOnlyEntry[5].nodeNt).toMatch(/^node_id: [1-9]\d*\n/m)
      expect(mailOnlyEntry[5].nodeNt).toContain(
        'admin_uds: ' + ANYDB_DEFAULT_MAIL_ADMIN_UDS + '\n'
      )
      expect(mailOnlyEntry[5].nodeNt).toContain(
        'admin_listen: 127.0.0.1:' + ANYDB_DEFAULT_MAIL_ADMIN_PORT + '\n'
      )
      expect(mailOnlyEntry[5].nodeNt).toContain('peer_listen: 192.0.2.4:9020\n')
      expect(mailOnlyEntry[5].nodeNt).toContain(
        'data_dir: /var/lib/anydb/mail\n'
      )

      // Sync mail-only with ip.nt (enable_ndppd=true) -> restarts route, ndppd, mail in order; no /etc/anydb/srv/.
      const mailWrites = [],
        mailRestarts = []
      let srvSyncCalls = 0
      const mailChanged = await fixtureConfSync(
        '192.0.2.4',
        22,
        mailOnlyEntry,
        {
          fileSync: async (
            _ip,
            _port,
            path,
            _content,
            mode,
            _postSh,
            _unit,
            extra = {}
          ) => {
            mailWrites.push({ path, mode, extra })
            return true
          },
          srvSync: async () => {
            srvSyncCalls += 1
            return []
          },
          restartUnits: async (units) => {
            mailRestarts.push(units)
          }
        }
      )
      expect(srvSyncCalls).toBe(0)
      expect(mailChanged.some((p) => p.includes('etc/anydb/srv/'))).toBe(false)
      expect(mailChanged).toContain('etc/anydb/mail.nt')
      expect(mailChanged).toContain('etc/anydb/mail/ip.nt')
      expect(mailChanged).toContain('etc/anydb/dkim.nt')
      expect(mailChanged).toContain('etc/anydb/node.nt')
      expect(mailChanged).not.toContain('etc/anydb/compact.nt')
      expect(mailChanged.join('\n')).not.toContain(SAMPLE_DKIM_V1)
      expect(mailChanged.join('\n')).not.toContain(SAMPLE_SRS)
      const ipWrite = mailWrites.find((w) => w.path === '/etc/anydb/mail/ip.nt')
      expect(ipWrite?.mode).toBe('640')
      expect(ipWrite?.extra?.dirSh).toContain(
        'install -d -m 0750 /etc/anydb/mail'
      )
      expect(ipWrite?.extra?.dirSh).toContain(
        'chown root:anydb /etc/anydb/mail'
      )
      expect(
        ipWrite?.extra?.preMvSh?.('"/etc/anydb/mail/ip.nt.tmp"')
      ).toContain('chown root:anydb')
      expect(mailRestarts).toEqual([
        [
          'anydb-ipv6-local-route.service',
          'anydb-ndppd.service',
          'anydb-mail.service'
        ]
      ])

      // Idempotent mail-only sync triggers zero restarts.
      const noopRestarts = []
      const noopChanged = await fixtureConfSync(
        '192.0.2.4',
        22,
        mailOnlyEntry,
        {
          fileSync: async () => false,
          restartUnits: async (units) => {
            noopRestarts.push(units)
          }
        }
      )
      expect(noopChanged).toEqual([])
      expect(noopRestarts).toEqual([])

      // srv+mail sync: mail files stay in /etc/anydb/, srvSync only receives srv entries.
      const srvMailEntry = fullPlan.get('srvmail'),
        srvMailPaths = [],
        srvSyncedNames = [],
        srvMailRestarts = []
      expect(srvMailEntry).toHaveLength(6)
      expect(srvMailEntry[4].isSrv).toBe(true)
      expect(srvMailEntry[4].isMail).toBe(true)
      expect(srvMailEntry[5].nodeNt).toContain('node_id: 100002\n')
      expect(srvMailEntry[5].nodeNt).toContain(
        'admin_uds: ' + ANYDB_DEFAULT_MAIL_ADMIN_UDS + '\n'
      )
      expect(srvMailEntry[5].nodeNt).toContain(
        'admin_listen: 127.0.0.1:' + ANYDB_DEFAULT_MAIL_ADMIN_PORT + '\n'
      )
      expect(srvMailEntry[5].nodeNt).toContain('peer_listen: 192.0.2.2:9020\n')
      await fixtureConfSync('192.0.2.2', 22, srvMailEntry, {
        fileSync: async (_ip, _port, path) => {
          srvMailPaths.push(path)
          return true
        },
        srvSync: async (entries) => {
          for (const [name] of entries) srvSyncedNames.push(name)
          return entries.map(([name]) => 'etc/anydb/srv/' + name)
        },
        restartUnits: async (units) => {
          srvMailRestarts.push(units)
        }
      })
      expect(srvMailPaths.some((p) => p.startsWith('/etc/anydb/srv/'))).toBe(
        false
      )
      expect(srvSyncedNames).not.toContain('mail.nt')
      expect(srvSyncedNames).not.toContain('ip.nt')
      expect(srvSyncedNames).not.toContain('dkim.nt')
      expect(srvMailPaths).toContain('/etc/anydb/mail.nt')
      expect(srvMailPaths).toContain('/etc/anydb/mail/ip.nt')
      expect(srvMailPaths).toContain('/etc/anydb/dkim.nt')
      expect(srvMailPaths).toContain('/etc/anydb/node.nt')
      expect(srvMailRestarts).toEqual([
        [
          'anydbd.service',
          'anydb-ipv6-local-route.service',
          'anydb-ndppd.service',
          'anydb-mail.service'
        ]
      ])

      // srv+mail changing only mail.nt restarts only anydb-mail.service.
      const mailOnlyRestarts = []
      await fixtureConfSync('192.0.2.2', 22, srvMailEntry, {
        fileSync: async (_ip, _port, path) => path === '/etc/anydb/mail.nt',
        srvSync: async () => [],
        restartUnits: async (units) => {
          mailOnlyRestarts.push(units)
        }
      })
      expect(mailOnlyRestarts).toEqual([['anydb-mail.service']])

      // srv+mail changing only srv restarts only anydbd.service.
      const srvOnlyRestarts = []
      await fixtureConfSync('192.0.2.2', 22, srvMailEntry, {
        fileSync: async () => false,
        srvSync: async () => ['etc/anydb/srv/node.nt'],
        restartUnits: async (units) => {
          srvOnlyRestarts.push(units)
        }
      })
      expect(srvOnlyRestarts).toEqual([['anydbd.service']])

      // ip.nt change with enable_ndppd=false omits anydb-ndppd.service.
      const noNdppdRestarts = []
      await anydbConfSync(
        '192.0.2.4',
        22,
        [
          'PEERS_V4="192.0.2.1"\n',
          null,
          null,
          null,
          null,
          { mailNt, ipNt: ipNtNoNdppd, dkimNt, nodeNt: null }
        ],
        {
          fileSync: async (_ip, _port, path) =>
            path === '/etc/anydb/mail/ip.nt',
          restartUnits: async (units) => {
            noNdppdRestarts.push(units)
          }
        }
      )
      expect(noNdppdRestarts).toEqual([
        ['anydb-ipv6-local-route.service', 'anydb-mail.service']
      ])

      // anydbConfSync rejects invalid mail.mailNt (missing/zero bucket_resource_id) before writing files.
      for (const badMailNt of [
        'enabled: true\nhostname: mx1.example.test\nport_li:\n  - 25\nsrs_secret: ' +
          SAMPLE_SRS +
          '\n',
        'enabled: true\nhostname: mx1.example.test\nport_li:\n  - 25\nsrs_secret: ' +
          SAMPLE_SRS +
          '\nbucket_resource_id: 0\n'
      ]) {
        await expect(
          anydbConfSync(
            '192.0.2.4',
            22,
            [
              'PEERS_V4="192.0.2.1"\n',
              null,
              null,
              null,
              null,
              { mailNt: badMailNt, ipNt: ipNtNoNdppd, dkimNt, nodeNt: null }
            ],
            {
              fileSync: async () => {
                throw Error('unexpected write')
              }
            }
          )
        ).rejects.toThrow('bucket_resource_id')
      }

      // anydbConfSync rejects invalid mail.nodeNt before writing files.
      for (const badNodeNt of [
        '',
        '   ',
        'node_id: mail1\0',
        'worker_core_cnt: 2\n',
        'node_id: mail1\n',
        'node_id: 0\n',
        'node_id: 256\n',
        'node_id: 100096\n',
        'node_id: 200192\n',
        'node_id: 4294967296\n',
        'node_id: 1\nnode_id: 2\n',
        'node_id: 1\nworker_core_cnt: 2\x07\n',
        'node_id: 1\n# comment\x1b\n',
        'node_id: 1\n\tworker_core_cnt: 2\n',
        'node_id: 1\nworker_core_cnt: 2\x7f\n'
      ]) {
        await expect(
          anydbConfSync(
            '192.0.2.4',
            22,
            [
              'PEERS_V4="192.0.2.1"\n',
              null,
              null,
              null,
              null,
              { mailNt, ipNt: ipNtNoNdppd, dkimNt, nodeNt: badNodeNt }
            ],
            {
              fileSync: async () => {
                throw Error('unexpected write')
              }
            }
          )
        ).rejects.toThrow('Invalid mail node.nt')
      }

      // Standalone anydbTlsSync appends anydb-mail.service when tls.isMail is true.
      const tlsUnits = []
      await anydbTlsSync(
        '192.0.2.2',
        22,
        {
          caCertPem: 'CA',
          certPem: 'CERT',
          keyPem: 'KEY',
          isSrv: true,
          isCompact: false,
          isMail: true
        },
        {
          fileSync: async () => true,
          restartUnits: async (units) => {
            tlsUnits.push(...units)
          }
        }
      )
      expect(tlsUnits).toEqual(['anydbd.service', 'anydb-mail.service'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('supports standalone mail-only cluster without srv nodes when explicit nodeNt is provided', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anydb-mail-solo-'))
    try {
      await setupPlanFixture(
        dir,
        `
        import { SOFT_ANYDB_MAIL } from 'lib/nix/SOFT.js'
        export default [
          { name: 'mail1', soft: [SOFT_ANYDB_MAIL] }
        ]`
      )
      const { anydbPlan } = await import(join(dir, 'nix/lib/sync.js')),
        plan = await anydbPlan(['mail1'], {
          pkiDir: join(dir, 'pki'),
          mailPlan: new Map([
            [
              'mail1',
              {
                mailNt: makeSampleMailNt(),
                ipNt: makeSampleIpNt({ enableNdppd: false }),
                dkimNt: makeSampleDkimNt(),
                nodeNt: 'node_id: 1001\nworker_core_cnt: 2\n'
              }
            ]
          ])
        })
      const entry = plan.get('mail1')
      expect(entry).toHaveLength(6)
      expect(entry[4].isMail).toBe(true)
      expect(entry[5].nodeNt).toBe('node_id: 1001\nworker_core_cnt: 2\n')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('rejects co-deploying anydb/compact and anydb/mail on the same host', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anydb-mail-compact-conflict-'))
    try {
      await setupPlanFixture(
        dir,
        `
        import {
          SOFT_ANYDB_COMPACT,
          SOFT_ANYDB_MAIL,
          SOFT_ANYDB_SRV
        } from 'lib/nix/SOFT.js'
        import { DISK_RAW_CNT, DISK_RAW_SIZE } from 'lib/nix/DISK.js'
        const disk = [[DISK_RAW_SIZE, '5G'], [DISK_RAW_CNT, 1]]
        export default [
          { name: 'srv1', disk, soft: [SOFT_ANYDB_SRV] },
          { name: 'mail1', soft: [SOFT_ANYDB_COMPACT, SOFT_ANYDB_MAIL] }
        ]`
      )
      const { anydbPlan } = await import(join(dir, 'nix/lib/sync.js'))
      await expect(
        anydbPlan(['srv1', 'mail1'], {
          pkiDir: join(dir, 'pki'),
          mailPlan: {
            mail1: {
              mailNt: makeSampleMailNt(),
              ipNt: makeSampleIpNt({ enableNdppd: false }),
              dkimNt: makeSampleDkimNt()
            }
          }
        })
      ).rejects.toThrow('Cannot co-deploy anydb/compact and anydb/mail')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('anydbMailNodeNtBuild', () => {
  const srv1 = [
      'srv1',
      '192.0.2.1',
      24,
      '',
      '2001:db8:100::1',
      64,
      '',
      1,
      1,
      22
    ],
    srvmail = [
      'srvmail',
      '192.0.2.2',
      24,
      '',
      '2001:db8:100::2',
      64,
      '',
      1,
      1,
      22
    ],
    mail1 = ['mail1', '192.0.2.4', 24, '', '2001:db8:100::4', 64, '', 1, 1, 22],
    baseNet = { rpc_port: 9000, compact_port: 9050, use_public_ip: true }

  test('keeps anydbNodeNtBuild hostname output unchanged while building u32 mail node_id and non-conflicting endpoints', () => {
    const compactNodeNt = anydbNodeNtBuild(mail1, [srv1, srvmail], baseNet)
    expect(compactNodeNt).toContain('node_id: mail1\n')
    expect(compactNodeNt).toContain('peer_listen: 192.0.2.4:9050\n')

    const colocated = anydbMailNodeNtBuild(srvmail, [srv1, srvmail], baseNet)
    expect(colocated).toContain('node_id: 100002\n')
    expect(colocated).toContain('data_dir: /var/lib/anydb/mail\n')
    expect(colocated).toContain(
      'admin_uds: ' + ANYDB_DEFAULT_MAIL_ADMIN_UDS + '\n'
    )
    expect(colocated).toContain(
      'admin_listen: 127.0.0.1:' + ANYDB_DEFAULT_MAIL_ADMIN_PORT + '\n'
    )
    expect(colocated).toContain('peer_listen: 192.0.2.2:9020\n')
    expect(colocated).toContain('kv_peer_li:\n  - 192.0.2.1:9000\n')
    expect(colocated).toContain('obj_peer_li:\n  - 192.0.2.1:9001\n')

    const fromHostLi = anydbMailNodeNtBuild(mail1, [srv1, srvmail], baseNet, {
      host_li: [srv1, srvmail, mail1]
    })
    expect(fromHostLi).toContain('node_id: 200003\n')

    const extractNodeId = (nt) => Number(/^node_id: (\d+)\n/m.exec(nt)[1]),
      srv2 = ['srv2', '192.0.2.5', 24, '', '2001:db8:100::5', 64, '', 1, 1, 22],
      compact1 = [
        'compact1',
        '192.0.2.3',
        24,
        '',
        '2001:db8:100::3',
        64,
        '',
        1,
        1,
        22
      ],
      pairHostLi = [mail1, srv1],
      pairIds = pairHostLi.map((h) =>
        extractNodeId(
          anydbMailNodeNtBuild(h, [srv1], baseNet, { host_li: pairHostLi })
        )
      )
    expect(new Set(pairIds).size).toBe(pairHostLi.length)

    const quadHostLi = [srv1, compact1, srv2, mail1],
      quadSrvLi = [srv1, srv2],
      quadIds = quadHostLi.map((h) =>
        extractNodeId(
          anydbMailNodeNtBuild(h, quadSrvLi, baseNet, { host_li: quadHostLi })
        )
      )
    expect(new Set(quadIds).size).toBe(quadHostLi.length)

    const fromHashA = anydbMailNodeNtBuild(mail1, [srv1, srvmail], baseNet),
      fromHashB = anydbMailNodeNtBuild(mail1, [srv1, srvmail], baseNet),
      match = /^node_id: (\d+)\n/m.exec(fromHashA)
    expect(fromHashA).toBe(fromHashB)
    expect(match).toBeTruthy()
    const hashId = Number(match[1])
    expect(hashId).toBeGreaterThan(0)
    expect(hashId).toBeLessThanOrEqual(0xffffffff)

    const v6 = anydbMailNodeNtBuild(srvmail, [srv1, srvmail], {
      ...baseNet,
      ip_mode: 'ipv6',
      compact_port: 9020
    })
    expect(v6).toContain('admin_listen: [::1]:9101\n')
    expect(v6).toContain('peer_listen: [2001:db8:100::2]:9023\n')

    const explicit = anydbMailNodeNtBuild(mail1, [], baseNet, {
      node_id: '42',
      worker_core_cnt: 2
    })
    expect(explicit).toContain('node_id: 42\n')
    expect(explicit).toContain('worker_core_cnt: 2\n')
    expect(explicit).not.toContain('kv_peer_li:')
    expect(explicit).not.toContain('obj_peer_li:')

    const multi = anydbMailNodeNtBuild(mail1, [srv1], baseNet, {
      node_id: 7,
      multi_channel: true
    })
    expect(multi).toContain('peer_listen_li:\n  - 192.0.2.4:9020\n')
    expect(multi).toContain('advertise_endpoint_li:\n')

    // Generated fallback IDs stay unique and never land on node_id % 256 === 0.
    expect(
      extractNodeId(
        anydbMailNodeNtBuild(mail1, [], baseNet, { host_index: 94 })
      )
    ).toBe(100095)
    expect(
      extractNodeId(
        anydbMailNodeNtBuild(mail1, [], baseNet, { host_index: 95 })
      )
    ).toBe(100097)
    expect(
      extractNodeId(
        anydbMailNodeNtBuild(mail1, [], baseNet, { host_index: 96 })
      )
    ).toBe(100098)

    const manySrv = Array.from({ length: 97 }, (_, idx) => [
        'srv-' + idx,
        '192.0.2.10',
        24,
        '',
        '2001:db8:100::10',
        64,
        '',
        1,
        1,
        22
      ]),
      srvIds = manySrv.map((h) =>
        extractNodeId(anydbMailNodeNtBuild(h, manySrv, baseNet))
      )
    expect(new Set(srvIds).size).toBe(manySrv.length)
    expect(srvIds[94]).toBe(100095)
    expect(srvIds[95]).toBe(100097)
    expect(srvIds[96]).toBe(100098)
    expect(srvIds.every((id) => (id & 0xff) !== 0)).toBe(true)

    const manyHosts = Array.from({ length: 193 }, (_, idx) => [
        'host-' + idx,
        '192.0.2.11',
        24,
        '',
        '2001:db8:100::11',
        64,
        '',
        1,
        1,
        22
      ]),
      hostIds = manyHosts.map((h) =>
        extractNodeId(
          anydbMailNodeNtBuild(h, [srv1], baseNet, { host_li: manyHosts })
        )
      )
    expect(new Set(hostIds).size).toBe(manyHosts.length)
    expect(hostIds[190]).toBe(200191)
    expect(hostIds[191]).toBe(200193)
    expect(hostIds[192]).toBe(200194)
    expect(hostIds.every((id) => (id & 0xff) !== 0)).toBe(true)

    // FNV-1a fallback whose raw hash low byte is 0x00 ('mail-hash-435' -> 0xcf8cb300) adjusts to non-zero low byte.
    const lowZeroHost = [
        'mail-hash-435',
        '192.0.2.12',
        24,
        '',
        '2001:db8:100::12',
        64,
        '',
        1,
        1,
        22
      ],
      lowZeroHashId = extractNodeId(
        anydbMailNodeNtBuild(lowZeroHost, [srv1], baseNet)
      )
    expect(lowZeroHashId).toBe(0xcf8cb301)
    expect((lowZeroHashId & 0xff) !== 0).toBe(true)
  })

  test('rejects invalid node_id values and co-located port/UDS conflicts', () => {
    for (const badId of [
      0,
      -1,
      1.5,
      Number.NaN,
      256,
      100096,
      200192,
      '256',
      '100096',
      '200192',
      0x100000000,
      '',
      '0',
      'abc',
      ' 7'
    ]) {
      expect(() =>
        anydbMailNodeNtBuild(srvmail, [srv1, srvmail], baseNet, {
          node_id: badId
        })
      ).toThrow('node_id')
    }
    expect(() =>
      anydbMailNodeNtBuild(srvmail, [srv1, srvmail], baseNet, {
        admin_listen: '127.0.0.1:9100'
      })
    ).toThrow('conflicts')
    expect(() =>
      anydbMailNodeNtBuild(srvmail, [srv1, srvmail], baseNet, {
        admin_uds: '/run/anydb/admin.sock'
      })
    ).toThrow('conflicts')
    expect(() =>
      anydbMailNodeNtBuild(srvmail, [srv1, srvmail], baseNet, {
        admin_uds: '/run/anydb//./admin.sock'
      })
    ).toThrow('conflicts')
    expect(() =>
      anydbMailNodeNtBuild(srvmail, [srv1, srvmail], {
        compact_port: 9050,
        use_public_ip: true
      })
    ).toThrow('rpc_port')
    expect(() =>
      anydbMailNodeNtBuild(srvmail, [srv1, srvmail], {
        rpc_port: 65534,
        compact_port: 9050,
        use_public_ip: true
      })
    ).toThrow('rpc_port')
    expect(() =>
      anydbMailNodeNtBuild(srvmail, [srv1, srvmail], baseNet, {
        peer_listen: '192.0.2.2:9000'
      })
    ).toThrow('conflicts')
    expect(() =>
      anydbMailNodeNtBuild(srvmail, [srv1, srvmail], baseNet, {
        peer_listen: '192.0.2.2:9050'
      })
    ).toThrow('conflicts')
    expect(() =>
      anydbMailNodeNtBuild(srvmail, [srv1, srvmail], baseNet, {
        mail_peer_port: 9002
      })
    ).toThrow('conflicts')
    expect(() =>
      anydbMailNodeNtBuild(mail1, [srv1], baseNet, {
        mail_peer_port: ANYDB_DEFAULT_MAIL_ADMIN_PORT
      })
    ).toThrow('conflicts')
    for (const badAdminUds of [
      'relative/mail.sock',
      '/run/anydb/mail\x07.sock',
      '/run/anydb/mail\x1b.sock',
      '/run/anydb/mail\x7f.sock'
    ]) {
      expect(() =>
        anydbMailNodeNtBuild(srvmail, [srv1, srvmail], baseNet, {
          admin_uds: badAdminUds
        })
      ).toThrow('absolute path')
    }
    expect(() =>
      anydbMailNodeNtBuild(srvmail, [srv1, srvmail], baseNet, {
        worker_core_cnt: 0
      })
    ).toThrow('worker_core_cnt')
  })
})

describe('mailPlanLoad, mailPlanValidate, and deploy --mail-plan wiring', () => {
  test('loads JSON and MJS mail plans safely and fails closed on invalid inputs without leaking secrets', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anydb-mail-loader-'))
    try {
      const mailNt = makeSampleMailNt(),
        ipNt = makeSampleIpNt({ enableNdppd: false }),
        dkimNt = makeSampleDkimNt(),
        jsonPath = join(dir, 'plan.json'),
        mjsPath = join(dir, 'plan.mjs'),
        badExtPath = join(dir, 'plan.txt'),
        badJsonPath = join(dir, 'broken.json'),
        noDefaultPath = join(dir, 'nodefault.mjs'),
        symlinkPath = join(dir, 'link.json'),
        subDir = join(dir, 'subdir')

      await writeFile(
        jsonPath,
        JSON.stringify({
          mail1: { mailNt, ipNt, dkimNt, nodeId: 99 }
        }),
        { mode: 0o600 }
      )
      await writeFile(
        mjsPath,
        'export default ' +
          JSON.stringify({
            mail1: {
              mailNt,
              ipNt,
              dkimNt,
              adminListen: '127.0.0.1:9111',
              adminUds: '/run/anydb/mail-custom.sock'
            }
          }) +
          '\n',
        { mode: 0o600 }
      )
      await writeFile(badExtPath, '{}')
      await writeFile(badJsonPath, '{"bad": ' + SAMPLE_DKIM_V1)
      await writeFile(noDefaultPath, 'export const foo = 1\n')
      await symlink(jsonPath, symlinkPath)
      await mkdir(subDir)

      const fromJson = await mailPlanLoad(jsonPath)
      expect(fromJson).toBeInstanceOf(Map)
      expect(fromJson.get('mail1')?.nodeId).toBe(99)

      const fromMjs = await mailPlanLoad(mjsPath)
      expect(fromMjs.get('mail1')?.adminListen).toBe('127.0.0.1:9111')
      expect(fromMjs.get('mail1')?.adminUds).toBe('/run/anydb/mail-custom.sock')

      for (const badPath of [
        '',
        '   ',
        join(dir, 'missing.json'),
        symlinkPath,
        subDir,
        badExtPath,
        noDefaultPath
      ]) {
        await expect(mailPlanLoad(badPath)).rejects.toThrow()
      }

      let jsonErr = null
      try {
        await mailPlanLoad(badJsonPath)
      } catch (err) {
        jsonErr = err
      }
      expect(jsonErr).toBeTruthy()
      expect(jsonErr.message).not.toContain(SAMPLE_DKIM_V1)

      for (const badPlan of [
        null,
        [],
        {},
        new Map(),
        Object.assign(Object.create(null), {
          __proto__: { mailNt, ipNt, dkimNt }
        }),
        { mail1: null },
        { mail1: { mailNt, ipNt } },
        { mail1: { mailNt, ipNt, dkimNt, nodeNt: '   ' } },
        { mail1: { mailNt, ipNt, dkimNt, nodeNt: 'worker_core_cnt: 2\n' } },
        { mail1: { mailNt, ipNt, dkimNt, nodeNt: 'node_id: mail1\n' } },
        { mail1: { mailNt, ipNt, dkimNt, nodeNt: 'node_id: 0\n' } },
        { mail1: { mailNt, ipNt, dkimNt, nodeNt: 'node_id: 256\n' } },
        { mail1: { mailNt, ipNt, dkimNt, nodeNt: 'node_id: 100096\n' } },
        { mail1: { mailNt, ipNt, dkimNt, nodeNt: 'node_id: 200192\n' } },
        { mail1: { mailNt, ipNt, dkimNt, nodeNt: 'node_id: 4294967296\n' } },
        {
          mail1: {
            mailNt,
            ipNt,
            dkimNt,
            nodeNt: 'node_id: 1\nnode_id: 2\n'
          }
        },
        {
          mail1: {
            mailNt,
            ipNt,
            dkimNt,
            nodeNt: 'node_id: 1\nworker_core_cnt: 2\x07\n'
          }
        },
        {
          mail1: {
            mailNt,
            ipNt,
            dkimNt,
            nodeNt: 'node_id: 1\n# esc\x1b\n'
          }
        },
        {
          mail1: {
            mailNt,
            ipNt,
            dkimNt,
            nodeNt: 'node_id: 1\n\tworker_core_cnt: 2\n'
          }
        },
        {
          mail1: {
            mailNt,
            ipNt,
            dkimNt,
            nodeNt: 'node_id: 1\nworker_core_cnt: 2\x7f\n'
          }
        },
        { mail1: { mailNt, ipNt, dkimNt, nodeId: 0 } },
        { mail1: { mailNt, ipNt, dkimNt, nodeId: 256 } },
        { mail1: { mailNt, ipNt, dkimNt, nodeId: 100096 } },
        { mail1: { mailNt, ipNt, dkimNt, nodeId: 200192 } },
        {
          mail1: {
            mailNt:
              'enabled: true\nhostname: mx1.example.test\nport_li:\n  - 25\nsrs_secret: ' +
              SAMPLE_SRS +
              '\n',
            ipNt,
            dkimNt
          }
        },
        {
          mail1: {
            mailNt:
              'enabled: true\nhostname: mx1.example.test\nport_li:\n  - 25\nsrs_secret: ' +
              SAMPLE_SRS +
              '\nbucket_resource_id: 0\n',
            ipNt,
            dkimNt
          }
        },
        { mail1: { mailNt, ipNt, dkimNt, adminUds: 'rel.sock' } }
      ]) {
        expect(() => mailPlanValidate(badPlan)).toThrow()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('hostDeployLi forwards OPT_MAIL_PLAN to anydbPlan and leaves default path unchanged', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anydb-deploy-mailplan-'))
    try {
      const jsonPath = join(dir, 'plan.json'),
        mailNt = makeSampleMailNt(),
        ipNt = makeSampleIpNt({ enableNdppd: false }),
        dkimNt = makeSampleDkimNt()
      await writeFile(
        jsonPath,
        JSON.stringify({ mail1: { mailNt, ipNt, dkimNt } }),
        {
          mode: 0o600
        }
      )
      const host = [
          'mail1',
          '192.0.2.4',
          24,
          '',
          '2001:db8:100::4',
          64,
          '',
          1,
          1,
          22
        ],
        calls = []

      await hostDeployLi([host], [[OPT_SYNC_ONLY, true]], {
        anydbPlan: async (...args) => {
          calls.push(args)
          return new Map()
        },
        diskSync: async () => [false, []],
        hostToolEnsure: async () => {}
      })
      expect(calls).toEqual([[['mail1']]])

      calls.length = 0
      await hostDeployLi(
        [host],
        [
          [OPT_SYNC_ONLY, true],
          [OPT_MAIL_PLAN, jsonPath]
        ],
        {
          anydbPlan: async (...args) => {
            calls.push(args)
            return new Map()
          },
          diskSync: async () => [false, []],
          hostToolEnsure: async () => {}
        }
      )
      expect(calls).toHaveLength(1)
      expect(calls[0][0]).toEqual(['mail1'])
      expect(calls[0][1].mailPlan).toBeInstanceOf(Map)
      expect(calls[0][1].mailPlan.has('mail1')).toBe(true)

      let planCalled = false
      await expect(
        hostDeployLi(
          [host],
          [
            [OPT_SYNC_ONLY, true],
            [OPT_MAIL_PLAN, join(dir, 'missing.json')]
          ],
          {
            anydbPlan: async () => {
              planCalled = true
              return new Map()
            }
          }
        )
      ).rejects.toThrow('Failed to access mail plan file')
      expect(planCalled).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('nix/deploy.js --mail-plan fails closed offline on missing or empty path', () => {
    const opsRoot = join(import.meta.dirname, '..')
    for (const args of [
      ['nix/deploy.js', '--sync-only', '--mail-plan'],
      [
        'nix/deploy.js',
        '--sync-only',
        '--mail-plan',
        '/nonexistent/anydb-mail-plan.json'
      ]
    ]) {
      const res = Bun.spawnSync([process.execPath, ...args], {
        cwd: opsRoot,
        env: { PATH: process.env.PATH || '' }
      })
      expect(res.exitCode).not.toBe(0)
      expect(res.stderr.toString()).toMatch(/mail plan/i)
    }
  })
})
