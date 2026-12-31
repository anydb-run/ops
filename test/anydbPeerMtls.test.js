import { X509Certificate, createPrivateKey } from 'node:crypto'
import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ARCH_ARM64, ARCH_X64, HOST_NAME, VIRT_KVM } from 'lib/host/flat.js'
import { anydbNodeNtBuild, anydbSrvNtBuild } from '../nix/lib/anydb.js'
import { anydbPkiEnsureCluster, hostSanCollect } from '../nix/lib/anydbPki.js'
import {
  OPT_SYNC_ONLY,
  hostDeployLi,
  hostDeployOrder
} from '../nix/lib/deploy.js'
import { anydbConfSync, anydbTlsSync } from '../nix/lib/sync.js'

const makeHost = (name, ipv4, ipv6, arch = ARCH_X64) => [
    name,
    ipv4,
    24,
    '198.51.100.254',
    ipv6,
    64,
    'fe80::1',
    arch,
    VIRT_KVM,
    22
  ],
  makeSyntheticCluster = () => {
    const srvLi = [
        makeHost('c-us-01', '198.51.100.11', '2001:db8:100::11'),
        makeHost('c-us-02', '198.51.100.12', '2001:db8:100::12'),
        makeHost('c-us-03', '198.51.100.13', '2001:db8:100::13')
      ],
      n1 = makeHost('n1', '203.0.113.42', '2001:db8:200::42', ARCH_ARM64)
    return { srvLi, n1, clusterLi: [...srvLi, n1] }
  }

describe('peer mTLS PKI, config generation, and sync permissions', () => {
  test('issues verifiable CA and IP-SAN/DNS-SAN leaf certs idempotently with 0600 key permissions', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anydb-pki-test-')),
      { clusterLi } = makeSyntheticCluster(),
      netCfg = {
        rpc_port: 9000,
        compact_port: 9310,
        use_public_ip: true,
        extra_ip_li: {
          n1: ['[203.0.113.43]']
        }
      }

    try {
      const first = await anydbPkiEnsureCluster(clusterLi, netCfg, {
          pkiDir: dir
        }),
        caX509 = new X509Certificate(first.caCertPem),
        caKeyStat = await stat(join(dir, 'peer-ca.key')),
        caCertStat = await stat(join(dir, 'peer-ca.pem')),
        dirStat = await stat(dir)

      expect(first.caCreated).toBe(true)
      expect(caX509.ca).toBe(true)
      expect(dirStat.mode & 0o777).toBe(0o700)
      expect(caKeyStat.mode & 0o777).toBe(0o600)
      expect(caCertStat.mode & 0o777).toBe(0o644)

      for (const host of clusterLi) {
        const name = host[HOST_NAME],
          entry = first.hosts.get(name),
          leafX509 = new X509Certificate(entry.certPem),
          leafPriv = createPrivateKey(entry.keyPem),
          { ipLi, dnsLi } = hostSanCollect(host, netCfg),
          keyStat = await stat(join(dir, name + '.key')),
          certStat = await stat(join(dir, name + '.pem'))

        expect(entry.rotated).toBe(true)
        expect(keyStat.mode & 0o777).toBe(0o600)
        expect(certStat.mode & 0o777).toBe(0o644)
        expect(leafX509.ca).toBe(false)
        expect(leafX509.verify(caX509.publicKey)).toBe(true)
        expect(leafX509.checkIssued(caX509)).toBe(true)
        expect(leafX509.checkPrivateKey(leafPriv)).toBe(true)
        for (const ip of ipLi) {
          expect(leafX509.checkIP(ip)).toBe(ip)
        }
        for (const dns of dnsLi) {
          expect(leafX509.checkHost(dns)).toBe(dns)
        }
        expect(leafX509.checkIP('192.0.2.250')).toBeUndefined()
      }

      // Second run reuses existing CA and all leaf certificates without rotation.
      const second = await anydbPkiEnsureCluster(clusterLi, netCfg, {
        pkiDir: dir
      })
      expect(second.caCreated).toBe(false)
      expect(second.caCertPem).toBe(first.caCertPem)
      for (const host of clusterLi) {
        const name = host[HOST_NAME]
        expect(second.hosts.get(name).rotated).toBe(false)
        expect(second.hosts.get(name).certPem).toBe(
          first.hosts.get(name).certPem
        )
        expect(second.hosts.get(name).keyPem).toBe(first.hosts.get(name).keyPem)
      }

      // Expanding one host's cluster IPs rotates only that host while preserving the CA.
      const updatedNet = {
          ...netCfg,
          extra_ip_li: {
            ...netCfg.extra_ip_li,
            n1: ['203.0.113.43', '2001:db8:200::44']
          }
        },
        third = await anydbPkiEnsureCluster(clusterLi, updatedNet, {
          pkiDir: dir
        })
      expect(third.caCreated).toBe(false)
      expect(third.hosts.get('n1').rotated).toBe(true)
      expect(
        new X509Certificate(third.hosts.get('n1').certPem).checkIP(
          '2001:db8:200::44'
        )
      ).toBe('2001:db8:200::44')
      expect(third.hosts.get('c-us-01').rotated).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('rejects symlink PKI files fail-closed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anydb-pki-sym-')),
      { srvLi } = makeSyntheticCluster()
    try {
      await writeFile(join(dir, 'decoy.pem'), 'bad')
      await symlink(join(dir, 'decoy.pem'), join(dir, 'peer-ca.pem'))
      await expect(
        anydbPkiEnsureCluster(
          [srvLi[0]],
          { use_public_ip: true },
          { pkiDir: dir }
        )
      ).rejects.toThrow('symlink')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('renders public cluster node.nt / srv node.nt with tls triplet and syncs 0640 root:anydb without leaking keys', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anydb-pki-sync-')),
      { srvLi, n1, clusterLi } = makeSyntheticCluster(),
      netCfg = { rpc_port: 9000, compact_port: 9310, use_public_ip: true }
    try {
      const pki = await anydbPkiEnsureCluster(clusterLi, netCfg, {
          pkiDir: dir
        }),
        n1NodeNt = anydbNodeNtBuild(n1, srvLi, netCfg),
        srv0Entries = anydbSrvNtBuild(srvLi[0], srvLi, netCfg, 2),
        srv0NodeNt = new Map(srv0Entries).get('node.nt')

      for (const content of [n1NodeNt, srv0NodeNt]) {
        expect(content).toContain(
          'tls:\n  peer_ca_cert: /etc/anydb/tls/peer-ca.pem\n  peer_cert: /etc/anydb/tls/peer.pem\n  peer_key: /etc/anydb/tls/peer.key\n'
        )
      }

      const opsLog = [],
        timeline = [],
        restarted = [],
        n1Cert = pki.hosts.get('n1'),
        changed = await anydbConfSync(
          '203.0.113.42',
          22,
          [
            'PEERS_V4="198.51.100.11"\n',
            n1NodeNt,
            'enabled: true\n',
            null,
            {
              caCertPem: pki.caCertPem,
              certPem: n1Cert.certPem,
              keyPem: n1Cert.keyPem,
              isSrv: false,
              isCompact: true
            }
          ],
          {
            fileSync: async (
              _ip,
              _port,
              path,
              content,
              mode,
              postSh,
              unit,
              extra = {}
            ) => {
              timeline.push('write:' + path)
              opsLog.push({ path, content, mode, postSh, unit, extra })
              return true
            },
            restartUnits: async (units) => {
              timeline.push('restart:' + units.join(','))
              restarted.push(units)
            }
          }
        )

      expect(changed).toEqual([
        'etc/anydb/tls/peer-ca.pem',
        'etc/anydb/tls/peer.pem',
        'etc/anydb/tls/peer.key',
        'etc/anydb/peers.env',
        'etc/anydb/node.nt',
        'etc/anydb/compact.nt'
      ])
      expect(changed.join('\n')).not.toContain('BEGIN PRIVATE KEY')
      // Single deferred restart after node.nt/compact.nt and tls/* are all in place.
      expect(restarted).toEqual([['anydb-compactd.service']])
      expect(timeline.at(-1)).toBe('restart:anydb-compactd.service')

      const keyWrite = opsLog.find(
          (op) => op.path === '/etc/anydb/tls/peer.key'
        ),
        certWrite = opsLog.find((op) => op.path === '/etc/anydb/tls/peer.pem'),
        caWrite = opsLog.find((op) => op.path === '/etc/anydb/tls/peer-ca.pem'),
        nodeWrite = opsLog.find((op) => op.path === '/etc/anydb/node.nt')
      expect(keyWrite?.mode).toBe('640')
      expect(keyWrite?.extra?.dirSh).toContain(
        'install -d -m 0750 /etc/anydb/tls'
      )
      expect(keyWrite?.extra?.dirSh).toContain(
        'chown root:anydb /etc/anydb/tls'
      )
      expect(
        keyWrite?.extra?.preMvSh?.('"/etc/anydb/tls/peer.key.tmp"')
      ).toContain('chown root:anydb')
      expect(nodeWrite?.extra?.preMvSh?.('"/etc/anydb/node.nt.tmp"')).toContain(
        'chown root:anydb'
      )
      expect(certWrite?.mode).toBe('644')
      expect(caWrite?.mode).toBe('644')

      // Storage node updates tls/* AND srv symlink BEFORE restarting anydbd.service once.
      const srvTimeline = [],
        srvRestarted = [],
        srvChanged = await anydbConfSync(
          '198.51.100.11',
          22,
          [
            'PEERS_V4="198.51.100.11"\n',
            null,
            null,
            srv0Entries,
            {
              caCertPem: pki.caCertPem,
              certPem: pki.hosts.get('c-us-01').certPem,
              keyPem: pki.hosts.get('c-us-01').keyPem,
              isSrv: true,
              isCompact: false
            }
          ],
          {
            fileSync: async (_ip, _port, path) => {
              srvTimeline.push('write:' + path)
              return true
            },
            srvSync: async () => {
              srvTimeline.push('srvSync')
              return srv0Entries.map(([name]) => 'etc/anydb/srv/' + name)
            },
            restartUnits: async (units) => {
              srvTimeline.push('restart:' + units.join(','))
              srvRestarted.push(units)
            }
          }
        )
      expect(srvChanged).toContain('etc/anydb/tls/peer.key')
      expect(srvChanged).toContain('etc/anydb/srv/node.nt')
      expect(srvRestarted).toEqual([['anydbd.service']])
      expect(srvTimeline.indexOf('srvSync')).toBeGreaterThan(
        srvTimeline.indexOf('write:/etc/anydb/tls/peer.key')
      )
      expect(srvTimeline.at(-1)).toBe('restart:anydbd.service')

      // Standalone anydbTlsSync retains immediate restart when called directly.
      const directRestarted = []
      await anydbTlsSync(
        '198.51.100.11',
        22,
        {
          caCertPem: pki.caCertPem,
          certPem: pki.hosts.get('c-us-01').certPem,
          keyPem: pki.hosts.get('c-us-01').keyPem,
          isSrv: true,
          isCompact: false
        },
        {
          fileSync: async () => true,
          restartUnits: async (units) => {
            directRestarted.push(...units)
          }
        }
      )
      expect(directRestarted).toEqual(['anydbd.service'])

      // hostDeployLi enforces storage servers before standalone compactor even when n1 is passed first.
      const fakePlan = new Map([
          [
            'n1',
            [
              '',
              n1NodeNt,
              'enabled: true\n',
              null,
              { isSrv: false, isCompact: true }
            ]
          ],
          [
            'c-us-01',
            ['', null, null, srv0Entries, { isSrv: true, isCompact: false }]
          ],
          [
            'c-us-02',
            ['', null, null, srv0Entries, { isSrv: true, isCompact: false }]
          ]
        ]),
        inputOrder = [n1, srvLi[0], srvLi[1]]
      expect(hostDeployOrder(inputOrder, fakePlan).map((h) => h[0])).toEqual([
        'c-us-01',
        'c-us-02',
        'n1'
      ])
      const syncedHosts = []
      await hostDeployLi(inputOrder, [[OPT_SYNC_ONLY, true]], {
        anydbPlan: async () => fakePlan,
        diskSync: async (_ip, _port, hostName) => {
          syncedHosts.push(hostName)
          return [false, ['etc/anydb/tls/peer.pem']]
        },
        hostToolEnsure: async () => {}
      })
      expect(syncedHosts).toEqual(['c-us-01', 'c-us-02', 'n1'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
