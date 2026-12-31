import { describe, expect, test } from 'bun:test'
import {
  MIG_DOMAIN,
  MIG_NS_CHANGED,
  MIG_NS_LI,
  MIG_RAW_COUNT,
  MIG_REC_COUNT,
  MIG_SKIP_LI,
  MIG_SYNC_STAT,
  MIG_ZONE_CREATED,
  MIG_ZONE_ID,
  dnsMigrate
} from 'lib/dns/migrate.js'

describe('dnsMigrate', () => {
  test('syncs records before switching NS and reads destination recordsets once', async () => {
    const call_li = [],
      log_li = [],
      existing_li = [
        [
          'rs-ns',
          'anydb.run.',
          'NS',
          172800,
          ['ns1.dst.com.', 'ns2.dst.com.'],
          true
        ]
      ],
      res = await dnsMigrate(
        '  AnyDB.Run. ',
        [
          async (domain) => {
            call_li.push('src_ns_li:' + domain)
            return ['dns1.hichina.com', 'dns2.hichina.com']
          },
          async (domain) => {
            call_li.push('src_rec_li:' + domain)
            return [
              ['@', 'A', '1.1.1.1', 600, null, 'default', 'ENABLE'],
              ['off', 'A', '2.2.2.2', 600, null, 'default', 'DISABLE']
            ]
          },
          async (domain, ns_li) => {
            call_li.push('src_ns_update:' + domain + ':' + ns_li.join(','))
          }
        ],
        [
          async (domain) => {
            call_li.push('dst_zone_ensure:' + domain)
            return ['zone-1', true]
          },
          async (zone_id) => {
            call_li.push('dst_rs_li:' + zone_id)
            return existing_li
          },
          async (zone_id, rec_li, passed_existing_li) => {
            call_li.push('dst_rec_sync:' + zone_id + ':' + rec_li.length)
            expect(passed_existing_li).toBe(existing_li)
            return [1, 0, 0]
          },
          (passed_existing_li, domain) => {
            call_li.push('dst_ns_extract:' + domain)
            expect(passed_existing_li).toBe(existing_li)
            return ['ns1.dst.com', 'ns2.dst.com']
          }
        ],
        (msg) => log_li.push(msg)
      )
    expect(call_li).toEqual([
      'src_ns_li:anydb.run',
      'src_rec_li:anydb.run',
      'dst_zone_ensure:anydb.run',
      'dst_rs_li:zone-1',
      'dst_rec_sync:zone-1:1',
      'dst_ns_extract:anydb.run',
      'src_ns_update:anydb.run:ns1.dst.com,ns2.dst.com'
    ])
    expect(res[MIG_DOMAIN]).toBe('anydb.run')
    expect(res[MIG_RAW_COUNT]).toBe(2)
    expect(res[MIG_REC_COUNT]).toBe(1)
    expect(res[MIG_SKIP_LI].length).toBe(1)
    expect(res[MIG_ZONE_ID]).toBe('zone-1')
    expect(res[MIG_ZONE_CREATED]).toBe(true)
    expect(res[MIG_SYNC_STAT]).toEqual([1, 0, 0])
    expect(res[MIG_NS_LI]).toEqual(['ns1.dst.com', 'ns2.dst.com'])
    expect(res[MIG_NS_CHANGED]).toBe(true)
    expect(log_li.some((line) => line.includes('skip [disabled]'))).toBe(true)
  })

  test('skips NS update when source NS already matches destination', async () => {
    let updated = false
    const res = await dnsMigrate(
      'anydb.run',
      [
        async () => ['NS2.DST.COM.', 'ns1.dst.com'],
        async () => [],
        async () => {
          updated = true
        }
      ],
      [
        async () => ['zone-1', false],
        async () => [],
        async () => [0, 0, 0],
        () => ['ns1.dst.com', 'ns2.dst.com']
      ],
      () => {}
    )
    expect(updated).toBe(false)
    expect(res[MIG_ZONE_CREATED]).toBe(false)
    expect(res[MIG_NS_CHANGED]).toBe(false)
  })
})
