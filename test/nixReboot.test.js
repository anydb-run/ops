import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { hostname } from 'node:os'
import {
  rebootConfirm,
  rebootVerify,
  rebootVolumeCount
} from '../nix/setup/lib/reboot.js'

const HOST = 'reboot-fixture',
  IP = '192.0.2.123',
  OLD = '22dce000-4321-4ffe-bbbf-f3d4d9650001',
  NEW = '22dce000-4321-4ffe-bbbf-f3d4d9650002',
  THIRD = '22dce000-4321-4ffe-bbbf-f3d4d9650003',
  DISK = ['vda', 100 * 2 ** 30, 512],
  BASE = `host=${HOST}
arch=x86_64
partition=4
p1_bytes=1048576
p2_bytes=134217728
p3_bytes=536870912
part_bytes=106699911168
tail_sectors=33
sector_bytes=512
fs_block_bytes=4096
root_device_bytes=52987691008
btrfs_bytes=52987691008`,
  LVM = `pv_count=1
pv_bytes=106674782208
pe_start=1048576
pe_bytes=16777216
pe_count=6358
vg_free_count=0
lv_root=52987691008
lv_anydb_raw0=26843545600
lv_anydb_raw1=26843545600
raw0_bytes=26843545600
raw1_bytes=26843545600`,
  BEFORE =
    BASE +
    '\n' +
    LVM +
    '\nboot_id=' +
    OLD +
    '\nroot_source=/dev/dm-0\nkernel=old\nboot_free=12345',
  AFTER =
    BASE +
    '\n' +
    LVM +
    '\nboot_id=' +
    NEW +
    '\nroot_source=/dev/dm-1\nkernel=new\nboot_free=23456',
  scheduleMock = (script, override = '') => {
    const { status, stdout } = spawnSync(
      'bash',
      [
        '-c',
        `
PATH=./no-external-tools
hostname() { echo ${HOST}; }
SSH_CONNECTION='192.0.2.1 54432 ${IP} 2200'
cat() { [[ "$*" == /proc/sys/kernel/random/boot_id ]] && echo ${OLD}; }
systemctl() { return 1; }
systemd-run() { echo "$*"; }
${override}
${script}`
      ],
      { encoding: 'utf8' }
    )
    if (status !== 0) throw new Error('Schedule rejected')
    expect(stdout.trim().split('\n')).toHaveLength(1)
    expect(stdout).toContain('--on-active=3s')
    expect(stdout).toContain('systemctl --no-block reboot')
    expect(stdout).not.toContain('force')
  },
  simulate = (
    report_li = [BEFORE, AFTER],
    id_li = [NEW],
    disk_li = [DISK, DISK],
    call_li = [],
    override = '',
    raw_cnt = 0
  ) => {
    let elapsed = 0
    return rebootVerify(
      HOST,
      IP,
      2200,
      8,
      () => {
        call_li.push('verify')
        return report_li.shift()
      },
      () => {
        call_li.push('probe')
        return disk_li.shift()
      },
      (script) => {
        call_li.push('schedule')
        scheduleMock(script, override)
      },
      () => {
        call_li.push('boot')
        return id_li.shift() ?? ''
      },
      raw_cnt,
      () => elapsed,
      (delay) => {
        elapsed += delay
      }
    )
  }

test('requires confirmation, an explicit single remote target and a finite timeout', async () => {
  expect(() => rebootConfirm([HOST], true, 240)).not.toThrow()
  for (const target_li of [[], [''], [HOST, HOST], [HOST, 'other']])
    expect(() => rebootConfirm(target_li, true, 240)).toThrow()
  expect(() => rebootConfirm([HOST], false, 240)).toThrow()
  for (const wait of [0, -1, 1.5, Infinity, NaN])
    expect(() => rebootConfirm([HOST], true, wait)).toThrow()
  await expect(rebootVerify(hostname(), IP, 2200, 8)).rejects.toThrow(
    'local host'
  )
  await expect(rebootVerify(HOST, '127.0.0.1', 2200, 8)).rejects.toThrow(
    'local host'
  )
})

test('waits for a new boot, checks both reports and tolerates free space and kernel changes', async () => {
  const call_li = []
  expect(await simulate(undefined, [OLD, '', NEW], undefined, call_li)).toEqual(
    [BEFORE, AFTER]
  )
  expect(call_li).toEqual([
    'verify',
    'probe',
    'schedule',
    'boot',
    'boot',
    'boot',
    'probe',
    'verify'
  ])
})

test('never schedules after invalid initial verification or a switched endpoint', async () => {
  for (const bad of [
    BEFORE.replace(OLD, 'invalid'),
    BEFORE.replace(HOST, 'other'),
    BEFORE + '\nboot_id=' + OLD,
    BEFORE.replace('pv_bytes=', 'missing=')
  ]) {
    const call_li = []
    await expect(simulate([bad], [], [], call_li)).rejects.toThrow()
    expect(call_li).toEqual(['verify'])
  }
  for (const override of [
    'hostname() { echo another; }',
    "SSH_CONNECTION='192.0.2.1 54432 192.0.2.124 2200'",
    "SSH_CONNECTION='192.0.2.1 54432 " + IP + " 22'",
    'cat() { echo ' + THIRD + '; }'
  ]) {
    const call_li = []
    await expect(
      simulate(undefined, [], undefined, call_li, override)
    ).rejects.toThrow('Schedule rejected')
    expect(call_li).toEqual(['verify', 'probe', 'schedule'])
  }
})

test('fails on timeout, malformed boot IDs, wrong hosts and second reboot', async () => {
  const call_li = []
  await expect(
    simulate(undefined, [OLD, '', OLD], undefined, call_li)
  ).rejects.toThrow('Timed out')
  expect(call_li).toEqual([
    'verify',
    'probe',
    'schedule',
    'boot',
    'boot',
    'boot'
  ])
  await expect(simulate(undefined, ['broken'])).rejects.toThrow(
    'Invalid SSH boot ID'
  )
  for (const bad of [
    AFTER.replace(HOST, 'other'),
    AFTER.replace(NEW, OLD),
    AFTER.replace(NEW, THIRD)
  ]) {
    await expect(simulate([BEFORE, bad])).rejects.toThrow()
  }
})

test('rejects changed disk geometry and changed, added or removed volumes', async () => {
  for (const next of [
    ['vdb', DISK[1], 512],
    ['vda', DISK[1] * 2, 512],
    ['vda', DISK[1], 4096]
  ]) {
    await expect(simulate(undefined, undefined, [DISK, next])).rejects.toThrow(
      'Root disk changed'
    )
  }
  for (const key of [
    'btrfs_bytes',
    'root_device_bytes',
    'part_bytes',
    'p3_bytes',
    'lv_anydb_raw0',
    'raw1_bytes',
    'pe_count',
    'vg_free_count'
  ]) {
    await expect(
      simulate([BEFORE, AFTER.replace(key + '=', key + '=1')])
    ).rejects.toThrow(key)
  }
  await expect(
    simulate([BEFORE, AFTER + '\nlv_unexpected=123'])
  ).rejects.toThrow('layout')
  await expect(
    simulate([BEFORE, AFTER.replace('raw1_bytes=', 'missing=')])
  ).rejects.toThrow('layout')
})

test('also checks directly mounted roots', async () => {
  const before = BASE + '\nboot_id=' + OLD + '\nroot_source=/dev/vda4',
    after = before.replace(OLD, NEW)
  expect(await simulate([before, after])).toEqual([before, after])
  await expect(
    simulate([before, after.replace('vda4', 'vdb4')])
  ).rejects.toThrow('root_source')
})

test('requires alias evidence only after a full server reboot', async () => {
  const srv = ['anydb/srv'],
    cnt = rebootVolumeCount(true, srv, 2),
    alias = (key) =>
      '\n' +
      key +
      '_alias=/dev/vg0/anydb_' +
      key +
      '\n' +
      key +
      '_dev=anydb:anydb:660',
    first = BEFORE + alias('raw0').replace('anydb:anydb:660', 'root:disk:660'),
    ready = AFTER + alias('raw0') + alias('raw1'),
    run = (after, count = cnt) =>
      simulate([first, after], [NEW], [DISK, DISK], [], '', count)
  expect(cnt).toBe(2)
  expect(await run(ready)).toEqual([first, ready])
  for (const non_server of [
    rebootVolumeCount(false, srv, 2),
    rebootVolumeCount(true, ['anydb/compact'], 2),
    rebootVolumeCount(true, [], 0)
  ]) {
    expect(non_server).toBe(0)
    expect(await run(AFTER, non_server)).toEqual([first, AFTER])
  }
  expect(() => rebootVolumeCount(true, srv, 0)).toThrow('volume count')
  for (const bad of [
    AFTER + alias('raw0'),
    ready.replace('/dev/vg0/anydb_raw1', '/dev/vg0/anydb_raw0'),
    ready.replace('raw0_alias=', 'ignored='),
    ready.replace('raw1_dev=anydb:anydb:660', 'raw1_dev=root:disk:660'),
    ready.replace('anydb:anydb:660', 'anydb:anydb:666'),
    ready.replace('anydb:anydb:660', 'anydb:disk:660')
  ])
    await expect(run(bad)).rejects.toThrow('/dev/anydb/raw')
  const single = (report) =>
      report
        .replace(/^(lv_anydb_raw1|raw1_bytes)=.*$/gm, '')
        .replaceAll('raw0', 'raw'),
    before = single(BEFORE),
    after = single(AFTER) + alias('raw')
  expect(
    await simulate([before, after], [NEW], [DISK, DISK], [], '', 1)
  ).toEqual([before, after])
})
