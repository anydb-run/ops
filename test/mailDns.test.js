import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LINE_DEFAULT } from 'conf/cloud/huawei/dns.js'
import { dnsRecordSync } from 'lib/cloud/huawei/dns/record.js'
import {
  dkimArgParse,
  dkimJsonLoad,
  mailDnsRecords,
  mailDnsSync,
  mailNodeParse
} from '../tool/dns/mail.js'

const OPS_ROOT = join(import.meta.dirname, '..'),
  DOMAIN = 'example.test',
  NODES_DUAL = [
    '198.51.100.1,2001:db8::1',
    '198.51.100.2,2001:db8::2',
    '198.51.100.3,2001:db8::3'
  ],
  createDnsMock = (initial_li = []) => {
    const row_li = structuredClone(initial_li),
      write_li = []
    let seq = 100
    const req = async (method, path, body) => {
      if (method === 'GET') {
        const query = new URLSearchParams(path.slice(1)),
          name = (query.get('name') ?? '').toLowerCase(),
          rows = name
            ? row_li.filter((row) => row.name.toLowerCase() === name)
            : row_li
        return {
          recordsets: structuredClone(rows),
          metadata: { total_count: rows.length }
        }
      }
      write_li.push([method, path, structuredClone(body)])
      if (method === 'POST') {
        const id = 'rs-' + String(++seq),
          row = { ...structuredClone(body), id, status: 'ACTIVE' }
        row_li.push(row)
        return row
      }
      const id = path.slice(1),
        idx = row_li.findIndex((row) => row.id === id)
      if (idx < 0) throw new Error('Unexpected DNS record id: ' + id)
      if (method === 'PUT') {
        row_li[idx] = { ...row_li[idx], ...structuredClone(body) }
        return row_li[idx]
      }
      if (method === 'DELETE') {
        row_li.splice(idx, 1)
        return null
      }
      throw new Error('Unexpected DNS method: ' + method)
    }
    return { req, row_li, write_li }
  },
  findRecord = (row_li, name, type) =>
    row_li.find((row) => row.name === name + '.' && row.type === type)

describe('mailNodeParse and mailDnsRecords', () => {
  test('generates dual-stack MX, SMTP, verification, SPF, DKIM, Return-Path, and DMARC records', () => {
    expect(mailNodeParse(['2001:db8::0001,198.51.100.1'])).toEqual([
      { host: '', ipv4: '198.51.100.1', ipv6: '2001:db8::1' }
    ])

    const records = mailDnsRecords({
      domain: 'Example.Test.',
      nodeLi: NODES_DUAL,
      verify: 'anydb-v1=test-token-123',
      dkim: {
        s1: 'v=DKIM1; k=ed25519; p=TESTPUBKEY1',
        s2: 'v=DKIM1; k=ed25519; p=TESTPUBKEY2'
      }
    })

    expect(records).toEqual([
      ['mx1.example.test', 'A', ['198.51.100.1'], LINE_DEFAULT],
      ['mx1.example.test', 'AAAA', ['2001:db8::1'], LINE_DEFAULT],
      ['mx2.example.test', 'A', ['198.51.100.2'], LINE_DEFAULT],
      ['mx2.example.test', 'AAAA', ['2001:db8::2'], LINE_DEFAULT],
      ['mx3.example.test', 'A', ['198.51.100.3'], LINE_DEFAULT],
      ['mx3.example.test', 'AAAA', ['2001:db8::3'], LINE_DEFAULT],
      [
        'smtp.example.test',
        'A',
        ['198.51.100.1', '198.51.100.2', '198.51.100.3'],
        LINE_DEFAULT
      ],
      [
        'smtp.example.test',
        'AAAA',
        ['2001:db8::1', '2001:db8::2', '2001:db8::3'],
        LINE_DEFAULT
      ],
      [
        'example.test',
        'MX',
        [
          '10 mx1.example.test.',
          '20 mx2.example.test.',
          '30 mx3.example.test.'
        ],
        LINE_DEFAULT
      ],
      [
        'example.test',
        'TXT',
        ['v=spf1 mx a:smtp.example.test -all'],
        LINE_DEFAULT
      ],
      [
        '_anydb-verify.example.test',
        'TXT',
        ['anydb-v1=test-token-123'],
        LINE_DEFAULT
      ],
      [
        's1._domainkey.example.test',
        'TXT',
        ['v=DKIM1; k=ed25519; p=TESTPUBKEY1'],
        LINE_DEFAULT
      ],
      [
        's2._domainkey.example.test',
        'TXT',
        ['v=DKIM1; k=ed25519; p=TESTPUBKEY2'],
        LINE_DEFAULT
      ],
      ['b.example.test', 'CNAME', ['smtp.example.test.'], LINE_DEFAULT],
      [
        '_dmarc.example.test',
        'TXT',
        ['v=DMARC1; p=quarantine; rua=mailto:dmarc@example.test'],
        LINE_DEFAULT
      ]
    ])
  })

  test('supports parameterized DMARC policy, custom selectors, omitted verify, and strict input validation', () => {
    const records = mailDnsRecords({
      domain: DOMAIN,
      nodeLi: [{ host: 'mail1', ipv4: '198.51.100.10' }],
      dmarcPolicy: 'reject',
      returnPath: 'mail1.example.test',
      spf: 'v=spf1 include:_spf.example.test -all',
      dkim: new Map([['ed1', 'v=DKIM1; k=ed25519; p=KEY']])
    })
    expect(
      records.some(([name]) => name === '_anydb-verify.example.test')
    ).toBe(false)
    expect(records).toContainEqual([
      'mail1.example.test',
      'AAAA',
      [],
      LINE_DEFAULT
    ])
    expect(records).toContainEqual([
      'b.example.test',
      'CNAME',
      ['mail1.example.test.'],
      LINE_DEFAULT
    ])
    expect(records).toContainEqual([
      '_dmarc.example.test',
      'TXT',
      ['v=DMARC1; p=reject; rua=mailto:dmarc@example.test'],
      LINE_DEFAULT
    ])
    expect(records).toContainEqual([
      'ed1._domainkey.example.test',
      'TXT',
      ['v=DKIM1; k=ed25519; p=KEY'],
      LINE_DEFAULT
    ])

    expect(() =>
      mailDnsRecords({ domain: 'invalid', nodeLi: ['198.51.100.1'] })
    ).toThrow('Valid mail domain')
    expect(() => mailDnsRecords({ domain: DOMAIN, nodeLi: [] })).toThrow(
      'At least one mail node'
    )
    expect(() =>
      mailDnsRecords({ domain: DOMAIN, nodeLi: ['not-an-ip'] })
    ).toThrow('Invalid node IP')
    expect(() =>
      mailDnsRecords({
        domain: DOMAIN,
        nodeLi: ['198.51.100.1,198.51.100.2']
      })
    ).toThrow('Duplicate IPv4')
    expect(() =>
      mailDnsRecords({
        domain: DOMAIN,
        nodeLi: ['198.51.100.1'],
        dmarcPolicy: 'allow'
      })
    ).toThrow('Invalid DMARC policy')
    expect(() =>
      mailDnsRecords({
        domain: DOMAIN,
        nodeLi: ['smtp=198.51.100.1']
      })
    ).toThrow('SMTP host cannot collide')
    expect(() => mailNodeParse(['=198.51.100.1'])).toThrow(
      'hostname must not be empty'
    )
    expect(() => mailNodeParse(['.=198.51.100.1'])).toThrow(
      'hostname must not be empty'
    )
    expect(() => mailNodeParse([{ host: '.', ipv4: '198.51.100.1' }])).toThrow(
      'hostname must not be empty'
    )
    expect(() =>
      mailDnsRecords({
        domain: DOMAIN,
        nodeLi: ['b=198.51.100.1']
      })
    ).toThrow('bounce CNAME')
    expect(() =>
      mailDnsRecords({
        domain: DOMAIN,
        nodeLi: ['198.51.100.1'],
        smtpHost: 'b'
      })
    ).toThrow('bounce CNAME')
    expect(() =>
      mailDnsRecords({
        domain: DOMAIN,
        nodeLi: ['198.51.100.1'],
        returnPath: 'b'
      })
    ).toThrow('Return-Path target cannot be')
    expect(() =>
      mailDnsRecords({
        domain: DOMAIN,
        nodeLi: ['198.51.100.1'],
        returnPath: 'b.' + DOMAIN
      })
    ).toThrow('Return-Path target cannot be')
    const upperDkim = mailDnsRecords({
      domain: DOMAIN,
      nodeLi: ['198.51.100.1'],
      dkim: dkimArgParse(
        ['S3=v=DKIM1; k=ed25519; p=UPPER'],
        undefined,
        undefined,
        new Map([['S1', 'v=DKIM1; k=ed25519; p=BASE']])
      )
    })
    expect(upperDkim).toContainEqual([
      's1._domainkey.' + DOMAIN,
      'TXT',
      ['v=DKIM1; k=ed25519; p=BASE'],
      LINE_DEFAULT
    ])
    expect(upperDkim).toContainEqual([
      's3._domainkey.' + DOMAIN,
      'TXT',
      ['v=DKIM1; k=ed25519; p=UPPER'],
      LINE_DEFAULT
    ])
    const dedupDkim = mailDnsRecords({
      domain: DOMAIN,
      nodeLi: ['198.51.100.1'],
      dkim: {
        s1: 'v=DKIM1; k=ed25519; p=OLD',
        S1: 'v=DKIM1; k=ed25519; p=NEW'
      }
    }).filter(([name]) => name === 's1._domainkey.' + DOMAIN)
    expect(dedupDkim).toEqual([
      [
        's1._domainkey.' + DOMAIN,
        'TXT',
        ['v=DKIM1; k=ed25519; p=NEW'],
        LINE_DEFAULT
      ]
    ])
    expect(() =>
      mailDnsRecords({
        domain: DOMAIN,
        nodeLi: ['198.51.100.1'],
        smtpHost: 'bad_label.' + DOMAIN
      })
    ).toThrow('Invalid DNS label')
    expect(() =>
      mailDnsRecords({
        domain: DOMAIN,
        nodeLi: ['198.51.100.1'],
        verify: 'ok\r\nevil'
      })
    ).toThrow('control characters not allowed')
    expect(() =>
      mailDnsRecords({
        domain: DOMAIN,
        nodeLi: ['198.51.100.1'],
        spf: 'v=spf1\n-all'
      })
    ).toThrow('control characters not allowed')
    expect(() =>
      mailDnsRecords({
        domain: DOMAIN,
        nodeLi: ['198.51.100.1'],
        dkim: { s1: 'v=DKIM1;\0bad' }
      })
    ).toThrow('control characters not allowed')

    // DMARC rua validation and custom values.
    const customRua = mailDnsRecords({
      domain: DOMAIN,
      nodeLi: ['198.51.100.1'],
      dmarcRua: 'mailto:a@example.test!10m, mailto:b@example.test'
    })
    expect(customRua).toContainEqual([
      '_dmarc.' + DOMAIN,
      'TXT',
      [
        'v=DMARC1; p=quarantine; rua=mailto:a@example.test!10m,mailto:b@example.test'
      ],
      LINE_DEFAULT
    ])
    const noRua = mailDnsRecords({
      domain: DOMAIN,
      nodeLi: ['198.51.100.1'],
      dmarcRua: ''
    })
    expect(noRua).toContainEqual([
      '_dmarc.' + DOMAIN,
      'TXT',
      ['v=DMARC1; p=quarantine'],
      LINE_DEFAULT
    ])
    for (const badRua of [
      'dmarc@example.test',
      'https://example.test/dmarc',
      'mailto:',
      'mailto:not-an-email',
      'mailto:bad@invalid',
      'mailto:dmarc@example.test; p=none',
      'mailto:dmarc@example.test,'
    ]) {
      expect(() =>
        mailDnsRecords({
          domain: DOMAIN,
          nodeLi: ['198.51.100.1'],
          dmarcRua: badRua
        })
      ).toThrow('Invalid DMARC rua')
    }

    // Optional /64 IPv6 outbound rotation SPF CIDR support and validation.
    const spfWithIp6 = mailDnsRecords({
      domain: DOMAIN,
      nodeLi: ['198.51.100.1,2001:db8:1::1'],
      spfIp6Cidr: ['2001:0db8:0001::/64', '2001:db8:1::/64', '2001:db8:2::/64']
    })
    expect(spfWithIp6).toContainEqual([
      DOMAIN,
      'TXT',
      [
        'v=spf1 mx a:smtp.example.test ip6:2001:db8:1::/64 ip6:2001:db8:2::/64 -all'
      ],
      LINE_DEFAULT
    ])
    expect(() =>
      mailDnsRecords({
        domain: DOMAIN,
        nodeLi: ['198.51.100.1'],
        spf: 'v=spf1 -all',
        spfIp6Cidr: ['2001:db8::/64']
      })
    ).toThrow('Use either --spf or --spf-ip6-cidr')
    for (const badCidr of [
      '',
      'not-a-cidr',
      '198.51.100.0/24',
      '2001:db8::1',
      '2001:db8::/0',
      '2001:db8::/129',
      '2001:db8::/abc',
      '2001:db8::/64/1'
    ]) {
      expect(() =>
        mailDnsRecords({
          domain: DOMAIN,
          nodeLi: ['198.51.100.1'],
          spfIp6Cidr: [badCidr]
        })
      ).toThrow('Invalid --spf-ip6-cidr')
    }
  })
})

describe('mailDnsSync and dnsRecordSync', () => {
  test('dry-run computes pending changes with zero writes, and repeated sync is idempotent', async () => {
    const { req, row_li, write_li } = createDnsMock([
        {
          id: 'sys-ns',
          name: DOMAIN + '.',
          type: 'NS',
          records: ['ns1.example.net.'],
          status: 'ACTIVE',
          default: true
        }
      ]),
      opts = {
        domain: DOMAIN,
        nodeLi: NODES_DUAL,
        verify: 'verify-tok',
        dkim: {
          s1: 'v=DKIM1; k=ed25519; p=TEST1',
          s2: 'v=DKIM1; k=ed25519; p=TEST2'
        }
      }

    for (const badTtl of [0, -1, 1.5]) {
      await expect(
        mailDnsSync(req, { ...opts, ttl: badTtl, dryRun: true })
      ).rejects.toThrow('Invalid DNS TTL')
    }

    const dry = await mailDnsSync(req, { ...opts, dryRun: true })
    expect(dry.dryRun).toBe(true)
    expect(dry.changes).toBe(15)
    expect(write_li).toEqual([])
    expect(row_li).toHaveLength(1)

    const first = await mailDnsSync(req, opts)
    expect(first.dryRun).toBe(false)
    expect(first.changes).toBe(15)
    expect(write_li).toHaveLength(15)
    expect(
      write_li.every(
        ([method, , body]) =>
          method === 'POST' && body.description === 'ops-mail'
      )
    ).toBe(true)
    expect(findRecord(row_li, 'mx1.' + DOMAIN, 'A').records).toEqual([
      '198.51.100.1'
    ])
    expect(findRecord(row_li, 'mx1.' + DOMAIN, 'AAAA').records).toEqual([
      '2001:db8::1'
    ])
    expect(findRecord(row_li, 'smtp.' + DOMAIN, 'A').records).toEqual([
      '198.51.100.1',
      '198.51.100.2',
      '198.51.100.3'
    ])
    expect(findRecord(row_li, DOMAIN, 'MX').records).toEqual([
      '10 mx1.example.test.',
      '20 mx2.example.test.',
      '30 mx3.example.test.'
    ])

    write_li.length = 0
    const repeat = await mailDnsSync(req, opts)
    expect(repeat.changes).toBe(0)
    expect(write_li).toEqual([])
  })

  test('handles diff create/update/delete, canonical IPv6 matching, and dual-stack transitions', async () => {
    const { req, row_li, write_li } = createDnsMock()

    // Phase 1: IPv4-only two nodes with quarantine DMARC and s1 selector.
    const phase1 = await mailDnsSync(req, {
      domain: DOMAIN,
      nodeLi: ['198.51.100.1', '198.51.100.2'],
      verify: 'tok-v1',
      dkim: { s1: 'v=DKIM1; k=ed25519; p=PUB1' },
      dmarcPolicy: 'quarantine'
    })
    expect(phase1.changes).toBe(9)
    expect(findRecord(row_li, 'mx1.' + DOMAIN, 'AAAA')).toBeUndefined()
    expect(findRecord(row_li, 'smtp.' + DOMAIN, 'AAAA')).toBeUndefined()

    // Simulate non-canonical IPv6 returned by upstream DNS API on mx2.
    row_li.push({
      id: 'manual-v6',
      name: 'mx2.' + DOMAIN + '.',
      type: 'AAAA',
      records: ['2001:0db8:0000:0000::2'],
      ttl: 300,
      line: LINE_DEFAULT,
      status: 'ACTIVE',
      description: 'ops-mail'
    })

    // Phase 2: Upgrade to dual-stack 3 nodes, add s2, tighten DMARC to reject, update mx1 IPv4.
    write_li.length = 0
    const phase2_opts = {
        domain: DOMAIN,
        nodeLi: [
          '198.51.100.11,2001:db8::11',
          '198.51.100.2,2001:db8::2',
          '198.51.100.3,2001:db8::3'
        ],
        verify: 'tok-v1',
        dkim: {
          s1: 'v=DKIM1; k=ed25519; p=PUB1',
          s2: 'v=DKIM1; k=ed25519; p=PUB2'
        },
        dmarcPolicy: 'reject'
      },
      phase2_dry = await mailDnsSync(req, { ...phase2_opts, dryRun: true })
    // mx1 A (PUT), mx1 AAAA (POST), mx3 A (POST), mx3 AAAA (POST), smtp A (PUT), smtp AAAA (POST),
    // MX (PUT), s2 (POST), _dmarc (PUT) => 9 changes (mx2 A & AAAA unchanged!).
    expect(phase2_dry.changes).toBe(9)
    expect(write_li).toEqual([])

    const phase2 = await mailDnsSync(req, phase2_opts)
    expect(phase2.changes).toBe(9)
    expect(
      write_li.map(([method, path, body]) => [
        method,
        path,
        body?.name ?? '',
        body?.type ?? ''
      ])
    ).toEqual([
      ['PUT', '/rs-101', 'mx1.example.test.', 'A'],
      ['POST', '', 'mx1.example.test.', 'AAAA'],
      ['POST', '', 'mx3.example.test.', 'A'],
      ['POST', '', 'mx3.example.test.', 'AAAA'],
      ['PUT', '/rs-103', 'smtp.example.test.', 'A'],
      ['POST', '', 'smtp.example.test.', 'AAAA'],
      ['PUT', '/rs-104', 'example.test.', 'MX'],
      ['POST', '', 's2._domainkey.example.test.', 'TXT'],
      ['PUT', '/rs-109', '_dmarc.example.test.', 'TXT']
    ])
    expect(findRecord(row_li, '_dmarc.' + DOMAIN, 'TXT').records).toEqual([
      '"v=DMARC1; p=reject; rua=mailto:dmarc@example.test"'
    ])

    // Phase 3: Remove IPv6 from mx1, retire s1 DKIM key, and drop _anydb-verify.
    write_li.length = 0
    const phase3_opts = {
        domain: DOMAIN,
        nodeLi: [
          '198.51.100.11',
          '198.51.100.2,2001:db8::2',
          '198.51.100.3,2001:db8::3'
        ],
        verify: '',
        dkim: {
          s1: '',
          s2: 'v=DKIM1; k=ed25519; p=PUB2'
        },
        dmarcPolicy: 'reject'
      },
      phase3 = await mailDnsSync(req, phase3_opts)
    expect(phase3.changes).toBe(4)
    expect(write_li.filter(([m]) => m === 'DELETE')).toHaveLength(3)
    expect(write_li.filter(([m]) => m === 'PUT')).toHaveLength(1)
    expect(findRecord(row_li, 'mx1.' + DOMAIN, 'AAAA')).toBeUndefined()
    expect(findRecord(row_li, 's1._domainkey.' + DOMAIN, 'TXT')).toBeUndefined()
    expect(findRecord(row_li, '_anydb-verify.' + DOMAIN, 'TXT')).toBeUndefined()
    expect(findRecord(row_li, 'smtp.' + DOMAIN, 'AAAA').records).toEqual([
      '2001:db8::2',
      '2001:db8::3'
    ])

    write_li.length = 0
    expect((await mailDnsSync(req, phase3_opts)).changes).toBe(0)
    expect(write_li).toEqual([])
  })

  test('protects foreign metadata and rejects conflicting CNAME before any write', async () => {
    const protected_mock = createDnsMock([
      {
        id: 'keep-1',
        name: '_dmarc.' + DOMAIN + '.',
        type: 'TXT',
        records: ['"v=DMARC1; p=none"'],
        ttl: 300,
        status: 'ACTIVE',
        description: 'manual-keep'
      }
    ])
    await expect(
      mailDnsSync(protected_mock.req, {
        domain: DOMAIN,
        nodeLi: ['198.51.100.1']
      })
    ).rejects.toThrow('Conflicting DNS metadata')
    expect(protected_mock.write_li).toEqual([])

    const cname_mock = createDnsMock([
      {
        id: 'cname-1',
        name: 'mx1.' + DOMAIN + '.',
        type: 'CNAME',
        records: ['other.example.net.'],
        ttl: 300,
        status: 'ACTIVE'
      }
    ])
    await expect(
      mailDnsSync(cname_mock.req, {
        domain: DOMAIN,
        nodeLi: ['198.51.100.1']
      })
    ).rejects.toThrow('Conflicting DNS record type')
    expect(cname_mock.write_li).toEqual([])

    const tag_delete_mock = createDnsMock([
      {
        id: 'tag-1',
        name: 's1._domainkey.' + DOMAIN + '.',
        type: 'TXT',
        records: ['"v=DKIM1; k=rsa; p=OLD"'],
        ttl: 300,
        status: 'ACTIVE',
        tags: ['do-not-delete']
      }
    ])
    await expect(
      dnsRecordSync(
        tag_delete_mock.req,
        [['s1._domainkey.' + DOMAIN, 'TXT', []]],
        true
      )
    ).rejects.toThrow('Conflicting DNS metadata')
    expect(tag_delete_mock.write_li).toEqual([])
  })
})

describe('CLI tool/dns/mail.js offline execution', () => {
  test('supports --print offline, fails closed without credentials, and runs --dry-run/apply/idempotent sync against local mock server', async () => {
    const print_proc = Bun.spawnSync(
      [
        process.execPath,
        '--no-env-file',
        'tool/dns/mail.js',
        DOMAIN,
        '--node',
        '198.51.100.1,2001:db8::1',
        '--s1',
        'v=DKIM1; k=ed25519; p=PRINTKEY',
        '--print'
      ],
      { cwd: OPS_ROOT, env: { PATH: process.env.PATH ?? '' } }
    )
    expect(print_proc.exitCode, print_proc.stderr.toString()).toBe(0)
    const printed = JSON.parse(print_proc.stdout.toString())
    expect(printed).toContainEqual([
      '_dmarc.example.test',
      'TXT',
      ['v=DMARC1; p=quarantine; rua=mailto:dmarc@example.test'],
      LINE_DEFAULT
    ])

    const bad_ttl = Bun.spawnSync(
      [
        process.execPath,
        '--no-env-file',
        'tool/dns/mail.js',
        DOMAIN,
        '--node',
        '198.51.100.1',
        '--ttl',
        '0',
        '--print'
      ],
      { cwd: OPS_ROOT, env: { PATH: process.env.PATH ?? '' } }
    )
    expect(bad_ttl.exitCode).not.toBe(0)
    expect(bad_ttl.stderr.toString()).toContain('Invalid --ttl')

    const bad_rua_cli = Bun.spawnSync(
      [
        process.execPath,
        '--no-env-file',
        'tool/dns/mail.js',
        DOMAIN,
        '--node',
        '198.51.100.1',
        '--dmarc-rua',
        'dmarc@example.test',
        '--print'
      ],
      { cwd: OPS_ROOT, env: { PATH: process.env.PATH ?? '' } }
    )
    expect(bad_rua_cli.exitCode).not.toBe(0)
    expect(bad_rua_cli.stderr.toString()).toContain('Invalid DMARC rua')

    const ok_ip6_cli = Bun.spawnSync(
      [
        process.execPath,
        '--no-env-file',
        'tool/dns/mail.js',
        DOMAIN,
        '--node',
        '198.51.100.1,2001:db8:1::1',
        '--spf-ip6-cidr',
        '2001:db8:1::/64',
        '--print'
      ],
      { cwd: OPS_ROOT, env: { PATH: process.env.PATH ?? '' } }
    )
    expect(ok_ip6_cli.exitCode, ok_ip6_cli.stderr.toString()).toBe(0)
    expect(JSON.parse(ok_ip6_cli.stdout.toString())).toContainEqual([
      DOMAIN,
      'TXT',
      ['v=spf1 mx a:smtp.example.test ip6:2001:db8:1::/64 -all'],
      LINE_DEFAULT
    ])

    const bad_ip6_cli = Bun.spawnSync(
      [
        process.execPath,
        '--no-env-file',
        'tool/dns/mail.js',
        DOMAIN,
        '--node',
        '198.51.100.1',
        '--spf-ip6-cidr',
        '198.51.100.0/24',
        '--print'
      ],
      { cwd: OPS_ROOT, env: { PATH: process.env.PATH ?? '' } }
    )
    expect(bad_ip6_cli.exitCode).not.toBe(0)
    expect(bad_ip6_cli.stderr.toString()).toContain('Invalid --spf-ip6-cidr')

    const no_cred = Bun.spawnSync(
      [
        process.execPath,
        '--no-env-file',
        'tool/dns/mail.js',
        DOMAIN,
        '--node',
        '198.51.100.1',
        '--dry-run'
      ],
      { cwd: OPS_ROOT, env: { PATH: process.env.PATH ?? '' } }
    )
    expect(no_cred.exitCode).not.toBe(0)
    expect(no_cred.stderr.toString()).toContain(
      'Missing Huawei Cloud credentials'
    )

    const { req, write_li } = createDnsMock(),
      auth_li = [],
      server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        async fetch(request) {
          auth_li.push(request.headers.get('authorization') ?? '')
          const url = new URL(request.url)
          if (request.method === 'GET' && url.pathname === '/v2/zones') {
            return Response.json({
              zones: [{ id: 'zone-test-1', name: DOMAIN + '.' }]
            })
          }
          const prefix = '/v2.1/zones/zone-test-1/recordsets'
          if (url.pathname.startsWith(prefix)) {
            const sub = url.pathname.slice(prefix.length) + url.search,
              body_txt = await request.text(),
              body = body_txt ? JSON.parse(body_txt) : undefined,
              out = await req(request.method, sub, body)
            return out === null
              ? new Response(null, { status: 204 })
              : Response.json(out)
          }
          return new Response('not found', { status: 404 })
        }
      })

    const runCli = async (args, env) => {
      const proc = Bun.spawn(args, {
          cwd: OPS_ROOT,
          env,
          stdout: 'pipe',
          stderr: 'pipe'
        }),
        [exitCode, stdout, stderr] = await Promise.all([
          proc.exited,
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text()
        ])
      return { exitCode, stdout, stderr }
    }

    try {
      const env = {
          PATH: process.env.PATH ?? '',
          HUAWEI_AK: 'TESTAK001',
          HUAWEI_SK: 'TESTSK001',
          HUAWEI_DNS_ENDPOINT: 'http://127.0.0.1:' + String(server.port)
        },
        base_args = [
          process.execPath,
          '--no-env-file',
          'tool/dns/mail.js',
          DOMAIN,
          '--node',
          '198.51.100.1,2001:db8::1',
          '--node',
          '198.51.100.2,2001:db8::2',
          '--node',
          '198.51.100.3,2001:db8::3',
          '--verify',
          'anydb-v1=cli-tok',
          '--s1',
          'v=DKIM1; k=ed25519; p=CLIS1',
          '--s2',
          'v=DKIM1; k=ed25519; p=CLIS2',
          '--dmarc-policy',
          'quarantine'
        ]

      const dry_proc = await runCli([...base_args, '--dry-run'], env)
      expect(dry_proc.exitCode, dry_proc.stderr).toBe(0)
      expect(dry_proc.stdout).toContain(
        '[dry-run] example.test: 15 DNS recordsets pending'
      )
      expect(write_li).toEqual([])
      expect(
        auth_li.every((hdr) =>
          hdr.startsWith('SDK-HMAC-SHA256 Access=TESTAK001')
        )
      ).toBe(true)

      const apply_proc = await runCli(base_args, env)
      expect(apply_proc.exitCode, apply_proc.stderr).toBe(0)
      expect(apply_proc.stdout).toContain(
        'example.test: 15 DNS recordsets synced'
      )
      expect(write_li).toHaveLength(15)

      write_li.length = 0
      const rerun_proc = await runCli(base_args, env)
      expect(rerun_proc.exitCode, rerun_proc.stderr).toBe(0)
      expect(rerun_proc.stdout).toContain(
        'example.test: 0 DNS recordsets synced'
      )
      expect(write_li).toEqual([])
    } finally {
      server.stop(true)
    }
  })

  test('dkimJsonLoad validates fail-closed and CLI --s1/--s2 override --dkim-json', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mail-dns-dkim-json-')),
      validPath = join(dir, 'dkim-valid.json'),
      badJsonPath = join(dir, 'dkim-bad.json'),
      emptySlotsPath = join(dir, 'dkim-empty.json'),
      wrongDomainPath = join(dir, 'dkim-wrong-domain.json'),
      notOkPath = join(dir, 'dkim-not-ok.json')

    const runCli = async (args) => {
      const proc = Bun.spawn(args, {
          cwd: OPS_ROOT,
          env: { PATH: process.env.PATH ?? '' },
          stdout: 'pipe',
          stderr: 'pipe'
        }),
        [exitCode, stdout, stderr] = await Promise.all([
          proc.exited,
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text()
        ])
      return { exitCode, stdout, stderr }
    }

    try {
      await writeFile(
        validPath,
        JSON.stringify({
          ok: true,
          domain: DOMAIN,
          slots: [
            {
              slot: 0,
              selector: 'S1',
              txt: 'v=DKIM1; k=rsa; p=JSON_S1'
            },
            {
              slot: 1,
              selector: 'S2',
              txt: 'v=DKIM1; k=rsa; p=JSON_S2'
            },
            {
              slot: 2,
              selector: 's3',
              txt: 'v=DKIM1; k=rsa; p=IGNORED'
            }
          ]
        })
      )
      await writeFile(badJsonPath, '{broken json')
      await writeFile(
        emptySlotsPath,
        JSON.stringify({ ok: true, domain: DOMAIN, slots: [] })
      )
      await writeFile(
        wrongDomainPath,
        JSON.stringify({
          ok: true,
          domain: 'other.example',
          slots: [{ slot: 0, selector: 's1', txt: 'v=DKIM1; k=rsa; p=X' }]
        })
      )
      await writeFile(
        notOkPath,
        JSON.stringify({ ok: false, domain: DOMAIN, slots: [] })
      )

      const loaded = await dkimJsonLoad(validPath, DOMAIN)
      expect([...loaded.entries()]).toEqual([
        ['s1', 'v=DKIM1; k=rsa; p=JSON_S1'],
        ['s2', 'v=DKIM1; k=rsa; p=JSON_S2']
      ])

      const overridden = dkimArgParse(
        ['s3=v=DKIM1; k=ed25519; p=EXTRA'],
        'v=DKIM1; k=ed25519; p=CLI_S1',
        undefined,
        loaded
      )
      expect([...overridden.entries()]).toEqual([
        ['s1', 'v=DKIM1; k=ed25519; p=CLI_S1'],
        ['s2', 'v=DKIM1; k=rsa; p=JSON_S2'],
        ['s3', 'v=DKIM1; k=ed25519; p=EXTRA']
      ])

      await expect(
        dkimJsonLoad(join(dir, 'missing.json'), DOMAIN)
      ).rejects.toThrow('Failed to read --dkim-json')
      await expect(dkimJsonLoad(badJsonPath, DOMAIN)).rejects.toThrow(
        'Invalid JSON in --dkim-json'
      )
      await expect(dkimJsonLoad(emptySlotsPath, DOMAIN)).rejects.toThrow(
        'No valid s1/s2 DKIM TXT slot'
      )
      await expect(dkimJsonLoad(wrongDomainPath, DOMAIN)).rejects.toThrow(
        'does not match target domain'
      )
      await expect(dkimJsonLoad(notOkPath, DOMAIN)).rejects.toThrow('ok=false')

      const cliPrint = await runCli([
        process.execPath,
        '--no-env-file',
        'tool/dns/mail.js',
        DOMAIN,
        '--node',
        '198.51.100.1,2001:db8::1',
        '--dkim-json',
        validPath,
        '--print'
      ])
      expect(cliPrint.exitCode, cliPrint.stderr).toBe(0)
      const printedRecords = JSON.parse(cliPrint.stdout)
      expect(printedRecords).toContainEqual([
        's1._domainkey.' + DOMAIN,
        'TXT',
        ['v=DKIM1; k=rsa; p=JSON_S1'],
        LINE_DEFAULT
      ])
      expect(printedRecords).toContainEqual([
        's2._domainkey.' + DOMAIN,
        'TXT',
        ['v=DKIM1; k=rsa; p=JSON_S2'],
        LINE_DEFAULT
      ])

      const cliOverride = await runCli([
        process.execPath,
        '--no-env-file',
        'tool/dns/mail.js',
        DOMAIN,
        '--node',
        '198.51.100.1,2001:db8::1',
        '--dkim-json',
        validPath,
        '--s1',
        'v=DKIM1; k=ed25519; p=OVERRIDE_S1',
        '--print'
      ])
      expect(cliOverride.exitCode, cliOverride.stderr).toBe(0)
      const overrideRecords = JSON.parse(cliOverride.stdout)
      expect(overrideRecords).toContainEqual([
        's1._domainkey.' + DOMAIN,
        'TXT',
        ['v=DKIM1; k=ed25519; p=OVERRIDE_S1'],
        LINE_DEFAULT
      ])
      expect(overrideRecords).toContainEqual([
        's2._domainkey.' + DOMAIN,
        'TXT',
        ['v=DKIM1; k=rsa; p=JSON_S2'],
        LINE_DEFAULT
      ])

      const cliMissing = await runCli([
        process.execPath,
        '--no-env-file',
        'tool/dns/mail.js',
        DOMAIN,
        '--node',
        '198.51.100.1,2001:db8::1',
        '--dkim-json',
        join(dir, 'missing.json'),
        '--print'
      ])
      expect(cliMissing.exitCode).not.toBe(0)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
