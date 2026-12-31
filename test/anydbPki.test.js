import { X509Certificate } from 'node:crypto'
import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ARCH_X64, HOST_NAME, VIRT_KVM } from 'lib/host/flat.js'
import {
  ANYDB_IP_MODE_DUAL,
  ANYDB_IP_MODE_V4,
  ANYDB_IP_MODE_V6,
  anydbEndpointLiBuild,
  anydbNodeNtBuild,
  anydbSrvNtBuild
} from '../nix/lib/anydb.js'
import { anydbPkiEnsureCluster, hostSanCollect } from '../nix/lib/anydbPki.js'

const makeHost = (name, ipv4, ipv6) => [
    name,
    ipv4,
    24,
    '198.51.100.254',
    ipv6,
    64,
    'fe80::1',
    ARCH_X64,
    VIRT_KVM,
    22
  ],
  stripEndpointHost = (addr) => {
    if (addr.startsWith('[')) return addr.slice(1, addr.indexOf(']'))
    return addr.slice(0, addr.lastIndexOf(':'))
  },
  extractAdvertiseIps = (ntContent) => {
    const out = [],
      lines = ntContent.split('\n')
    let inSection = false
    for (const line of lines) {
      if (line === 'advertise_endpoint_li:') {
        inSection = true
        continue
      }
      if (inSection && /^\S/.test(line)) break
      if (inSection) {
        const m = /^\s+addr:\s+(\S+)$/.exec(line)
        if (m) out.push(stripEndpointHost(m[1]))
      }
    }
    return out
  }

describe('anydbPki extra_ip_li handling and SAN parity with anydb.js', () => {
  test('hostSanCollect merges array opts.extra_ip_li with net_cfg.extra_ip_li, normalizes, deduplicates, and filters invalid entries', () => {
    const host = makeHost('node-a', '198.51.100.11', '2001:db8:100::11'),
      netCfg = {
        extra_ip_li: {
          'node-a': ['192.0.2.10', { ip: ' [2001:db8:300::10] ' }],
          'node-b': ['192.0.2.99']
        }
      },
      opts = {
        extra_ip_li: [
          '198.51.100.11',
          ' 203.0.113.20 ',
          { ip: '[2001:db8:200::20]' },
          { ip: '192.0.2.10' },
          '',
          null,
          'not-an-ip',
          { ip: '999.0.0.1' }
        ]
      }

    expect(hostSanCollect(host, netCfg, opts)).toEqual({
      hostName: 'node-a',
      dnsLi: ['node-a'],
      ipLi: [
        '192.0.2.10',
        '198.51.100.11',
        '2001:db8:100::11',
        '2001:db8:200::20',
        '2001:db8:300::10',
        '203.0.113.20'
      ]
    })
  })

  test('hostSanCollect selects only matching host entry from map opts.extra_ip_li', () => {
    const hostA = makeHost('node-a', '198.51.100.11', '2001:db8:100::11'),
      hostB = makeHost('node-b', '198.51.100.12', '2001:db8:100::12'),
      hostC = makeHost('node-c', '198.51.100.13', ''),
      netCfg = {
        extra_ip_li: {
          'node-a': ['192.0.2.11']
        }
      },
      opts = {
        extra_ip_li: {
          'node-a': ['203.0.113.11', { ip: '[2001:db8:200::11]' }],
          'node-b': ['203.0.113.12'],
          'node-c': 'invalid-non-array'
        }
      }

    expect(hostSanCollect(hostA, netCfg, opts).ipLi).toEqual([
      '192.0.2.11',
      '198.51.100.11',
      '2001:db8:100::11',
      '2001:db8:200::11',
      '203.0.113.11'
    ])
    expect(hostSanCollect(hostB, netCfg, opts).ipLi).toEqual([
      '198.51.100.12',
      '2001:db8:100::12',
      '203.0.113.12'
    ])
    expect(hostSanCollect(hostC, netCfg, opts).ipLi).toEqual(['198.51.100.13'])
  })

  test('hostSanCollect rejects invalid host names and hosts without valid IPs', () => {
    expect(() => hostSanCollect(makeHost('', '198.51.100.11', ''))).toThrow(
      'Invalid host name'
    )
    expect(() =>
      hostSanCollect(makeHost('node\na', '198.51.100.11', ''))
    ).toThrow('Invalid host name')
    expect(() =>
      hostSanCollect(
        makeHost('node-empty', '', ''),
        {},
        {
          extra_ip_li: ['bad-ip']
        }
      )
    ).toThrow('Missing IP addresses')
  })

  test('hostSanCollect SANs include every endpoint IP emitted by anydb.js for both array and map extra_ip_li', () => {
    const srvLi = [
        makeHost('srv-01', '198.51.100.21', '2001:db8:100::21'),
        makeHost('srv-02', '198.51.100.22', '2001:db8:100::22')
      ],
      compact = makeHost('cmp-01', '203.0.113.31', '2001:db8:200::31'),
      extraArray = [
        {
          ip: '192.0.2.21',
          net_class: 'private',
          planes: ['data'],
          nic_group: 1,
          weight: 100
        },
        {
          ip: '[2001:db8:300::21]',
          net_class: 'public',
          planes: ['bulk'],
          nic_group: 2,
          weight: 80
        }
      ],
      extraMap = {
        'srv-01': [
          {
            ip: '192.0.2.31',
            net_class: 'private',
            planes: ['control', 'data']
          },
          '2001:db8:400::31'
        ],
        'cmp-01': [
          '203.0.113.41',
          { ip: '[2001:db8:400::41]', planes: ['bulk'] }
        ]
      }

    for (const ip_mode of [
      ANYDB_IP_MODE_V4,
      ANYDB_IP_MODE_V6,
      ANYDB_IP_MODE_DUAL
    ]) {
      const netCfg = {
        ip_mode,
        rpc_port: 9000,
        compact_port: 9310,
        use_public_ip: true,
        extra_ip_li: {
          'srv-01': ['192.0.2.1']
        }
      }

      for (const opts of [
        { multi_channel: true, extra_ip_li: extraArray },
        { multi_channel: true, extra_ip_li: extraMap }
      ]) {
        const srvSan = hostSanCollect(srvLi[0], netCfg, opts),
          srvEndpoints = anydbEndpointLiBuild(
            srvLi[0],
            netCfg,
            netCfg.rpc_port,
            opts
          ),
          srvEndpointIps = Array.from(
            new Set(srvEndpoints.map((ep) => stripEndpointHost(ep.addr)))
          ).sort(),
          srvNodeNt = new Map(
            anydbSrvNtBuild(srvLi[0], srvLi, netCfg, 2, opts)
          ).get('node.nt'),
          srvAdvIps = extractAdvertiseIps(srvNodeNt)

        if (ip_mode === ANYDB_IP_MODE_DUAL) {
          expect(srvSan.ipLi).toEqual(srvEndpointIps)
        } else {
          for (const ip of srvEndpointIps) {
            expect(srvSan.ipLi).toContain(ip)
          }
        }
        expect(srvAdvIps.length).toBeGreaterThan(0)
        for (const ip of srvAdvIps) {
          expect(srvSan.ipLi).toContain(ip)
        }

        const cmpSan = hostSanCollect(compact, netCfg, opts),
          cmpNodeNt = anydbNodeNtBuild(compact, srvLi, netCfg, opts),
          cmpAdvIps = extractAdvertiseIps(cmpNodeNt)
        expect(cmpAdvIps.length).toBeGreaterThan(0)
        for (const ip of cmpAdvIps) {
          expect(cmpSan.ipLi).toContain(ip)
        }
      }
    }
  })

  test('anydbPkiEnsureCluster applies array extra_ip_li to all hosts and rotates when updated', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anydb-pki-arr-')),
      hostLi = [
        makeHost('srv-01', '198.51.100.11', '2001:db8:100::11'),
        makeHost('srv-02', '198.51.100.12', '2001:db8:100::12')
      ],
      netCfg = { rpc_port: 9000, compact_port: 9310, use_public_ip: true }

    try {
      const initialExtra = ['192.0.2.50', { ip: '[2001:db8:500::50]' }],
        first = await anydbPkiEnsureCluster(hostLi, netCfg, {
          pkiDir: dir,
          extra_ip_li: initialExtra
        })

      expect(first.caCreated).toBe(true)
      for (const host of hostLi) {
        const entry = first.hosts.get(host[HOST_NAME]),
          x509 = new X509Certificate(entry.certPem)
        expect(entry.rotated).toBe(true)
        expect(x509.checkIP('192.0.2.50')).toBe('192.0.2.50')
        expect(x509.checkIP('2001:db8:500::50')).toBe('2001:db8:500::50')
      }

      const second = await anydbPkiEnsureCluster(hostLi, netCfg, {
        pkiDir: dir,
        extra_ip_li: initialExtra
      })
      expect(second.caCreated).toBe(false)
      for (const host of hostLi) {
        expect(second.hosts.get(host[HOST_NAME]).rotated).toBe(false)
      }

      const third = await anydbPkiEnsureCluster(hostLi, netCfg, {
        pkiDir: dir,
        extra_ip_li: [...initialExtra, '203.0.113.50']
      })
      expect(third.caCreated).toBe(false)
      expect(third.caCertPem).toBe(first.caCertPem)
      for (const host of hostLi) {
        const entry = third.hosts.get(host[HOST_NAME]),
          x509 = new X509Certificate(entry.certPem)
        expect(entry.rotated).toBe(true)
        expect(x509.checkIP('203.0.113.50')).toBe('203.0.113.50')
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('anydbPkiEnsureCluster scopes map extra_ip_li per host and rotates only the affected host', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anydb-pki-map-')),
      hostLi = [
        makeHost('srv-01', '198.51.100.11', '2001:db8:100::11'),
        makeHost('srv-02', '198.51.100.12', '2001:db8:100::12')
      ],
      netCfg = { rpc_port: 9000, compact_port: 9310, use_public_ip: true }

    try {
      const first = await anydbPkiEnsureCluster(hostLi, netCfg, {
          pkiDir: dir,
          extra_ip_li: {
            'srv-01': ['192.0.2.11', { ip: '[2001:db8:600::11]' }],
            'srv-02': ['192.0.2.12']
          }
        }),
        x1 = new X509Certificate(first.hosts.get('srv-01').certPem),
        x2 = new X509Certificate(first.hosts.get('srv-02').certPem)

      expect(x1.checkIP('192.0.2.11')).toBe('192.0.2.11')
      expect(x1.checkIP('2001:db8:600::11')).toBe('2001:db8:600::11')
      expect(x1.checkIP('192.0.2.12')).toBeUndefined()

      expect(x2.checkIP('192.0.2.12')).toBe('192.0.2.12')
      expect(x2.checkIP('192.0.2.11')).toBeUndefined()
      expect(x2.checkIP('2001:db8:600::11')).toBeUndefined()

      // Updating only srv-01's map entry rotates only srv-01 while preserving CA and srv-02.
      const second = await anydbPkiEnsureCluster(hostLi, netCfg, {
          pkiDir: dir,
          extra_ip_li: {
            'srv-01': ['192.0.2.11', '[2001:db8:600::11]', '203.0.113.11'],
            'srv-02': ['192.0.2.12']
          }
        }),
        x1Updated = new X509Certificate(second.hosts.get('srv-01').certPem)

      expect(second.caCreated).toBe(false)
      expect(second.caCertPem).toBe(first.caCertPem)
      expect(second.hosts.get('srv-01').rotated).toBe(true)
      expect(x1Updated.checkIP('203.0.113.11')).toBe('203.0.113.11')
      expect(second.hosts.get('srv-02').rotated).toBe(false)
      expect(second.hosts.get('srv-02').certPem).toBe(
        first.hosts.get('srv-02').certPem
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
