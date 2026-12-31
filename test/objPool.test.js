import { expect, test } from 'bun:test'
import objPoolBuild from '../nix/lib/objPool.js'

const HOST_LI = ['obj-c', 'obj-a', 'obj-b'],
  IP_LI = ['10.1.1.3', '172.16.1.1', '192.168.1.2'],
  ET_LI = [
    ['obj-b', IP_LI[2]],
    ['outside', '10.1.1.4'],
    ['obj-c', IP_LI[0], 0, 0, '203.0.113.26'],
    ['obj-a', IP_LI[1]]
  ],
  OBJ_NT = `enabled: true
nvme_li:
  -
    path: /dev/anydb/raw0
    ec_k: 4
    ec_m: 2
  -
    path: /dev/anydb/raw1
    ec_k: 4
    ec_m: 2
`

test('stable three-node object files use only selected EasyTier addresses', () => {
  const plan = objPoolBuild(HOST_LI, ET_LI)
  expect(plan.length).toBe(3)
  for (const [i, [name, file_li]] of plan.entries()) {
    expect(name).toBe(HOST_LI[i])
    const node_nt =
      'node_id: ' +
      (i + 1) +
      '\nworker_core_cnt: 1\npeer_listen: ' +
      IP_LI[i] +
      `:31320
admin_listen: 127.0.0.1:31325
data_dir: /var/lib/anydb/srv
uds_dir: /run/adbpool
kv_enabled: false
consensus_enabled: false
obj_peer_li:
  - 10.1.1.3:31321
  - 172.16.1.1:31321
  - 192.168.1.2:31321
`
    expect(file_li).toEqual([
      ['node.nt', node_nt],
      ['obj.nt', OBJ_NT]
    ])
  }
  expect(objPoolBuild(HOST_LI, ET_LI.toReversed())).toEqual(plan)
})

test('selection is exactly three unique named hosts with unique mappings', () => {
  for (const name_li of [
    HOST_LI.slice(1),
    [...HOST_LI, 'outside'],
    ['obj-b', 'obj-b', 'obj-c'],
    ['obj-a', 'obj-b', ''],
    ['obj-a', 'obj-b', '..'],
    ['obj-a', 'obj-b', 'obj-c\n']
  ]) {
    expect(() => objPoolBuild(name_li, ET_LI)).toThrow('three distinct')
  }
  expect(() => objPoolBuild(HOST_LI, ET_LI.slice(1))).toThrow('Missing')
  expect(() => objPoolBuild(HOST_LI, [...ET_LI, ET_LI[0]])).toThrow(
    'Duplicate EasyTier host'
  )
  expect(() =>
    objPoolBuild(HOST_LI, [['obj-b', IP_LI[0]], ...ET_LI.slice(1)])
  ).toThrow('Duplicate EasyTier IPv4')
  expect(() => objPoolBuild(HOST_LI, [...ET_LI, ['alias', IP_LI[1]]])).toThrow(
    'Duplicate EasyTier IPv4'
  )
})

test('rejects non-private or invalid tunnel values without public fallback', () => {
  for (const ip of [
    '',
    '203.0.113.26',
    '127.0.0.1',
    'fd00::1',
    '10.1.2.256',
    IP_LI[2] + '/24',
    IP_LI[2] + '\nkv_enabled: true'
  ]) {
    const invalid = [['obj-b', ip, 0, 0, IP_LI[2]], ...ET_LI.slice(1)]
    expect(() => objPoolBuild(HOST_LI, invalid)).toThrow(
      'private EasyTier IPv4'
    )
  }
})
