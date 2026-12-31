import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import write from '@3-/write'
import { flashGuard } from '../nix/setup/lib/dd.js'
import {
  DISK_BYTES,
  DISK_NAME,
  SECTOR_BYTES,
  diskProbeResult,
  diskProbeScript
} from '../nix/lib/disk/probe.js'

const SERVER = '192.0.2.10',
  GROUP = 'abcdef0123456789abcdef0123456789',
  BLOCK = 'sys/class/block',
  ROOT = BLOCK + '/dm-0',
  TREE = 'sys/fs/btrfs/volume',
  sandboxPath = (script) =>
    script
      .replaceAll('/sys/class/', './sys/class/')
      .replaceAll('/sys/fs/', './sys/fs/'),
  SCRIPT = sandboxPath(diskProbeScript('node-a', SERVER, 22)),
  sandbox = async (check) => {
    const dir = await mkdtemp(join(tmpdir(), 'nix-probe-')),
      path = (name) => join(dir, name),
      put = (name, data) => write(path(name), data + '\n'),
      run = (fault = '', script = SCRIPT) => {
        const { status, stdout, stderr } = spawnSync(
          'bash',
          [
            '-c',
            `
PATH=./no-external-tools
SSH_CONNECTION='192.0.2.20 55888 ${SERVER} 22'
hostname() { echo node-a; }
findmnt() {
  [[ "$*" == '-nro FSTYPE,SOURCE -M / --nofsroot' ]] || return 1
  echo 'btrfs /dev/mapper/vg0-root'
}
readlink() {
  case "$*" in
    '-e /dev/mapper/vg0-root') echo /dev/dm-0 ;;
    '-e /dev/vda4') echo /dev/vda4 ;;
    '-e ./sys/class/block/vda4') echo ./sys/class/block/vda/vda4 ;;
    *) return 1 ;;
  esac
}
lsblk() { [[ "$*" == '-dnro TYPE /dev/vda' ]] && echo disk; }
vgs() {
  [[ "$*" == '--readonly --nohints --devices /dev/vda4 --noheadings -o vg_uuid,pv_count' ]] || return 1
  echo '  abcdef-0123-4567-89ab-cdef-0123-456789 1'
}
${fault}
${script}
`
          ],
          { cwd: dir, encoding: 'utf8' }
        )
        if (status !== 0) throw new Error(stderr)
        return script === SCRIPT ? diskProbeResult(stdout) : stdout
      }
    try {
      put(BLOCK + '/vda/device/type', 0)
      put(BLOCK + '/vda/vda4/partition', 4)
      put(BLOCK + '/vda/size', 536870912)
      put(BLOCK + '/vda/queue/logical_block_size', 512)
      put(BLOCK + '/sr0/device/type', 5)
      put(ROOT + '/dm/uuid', 'LVM-' + GROUP + GROUP)
      await mkdir(path(ROOT + '/slaves'))
      await mkdir(path(TREE + '/devices'), { recursive: true })
      put(TREE + '/devinfo/1/missing', 0)
      await symlink('vda/vda4', path(BLOCK + '/vda4'))
      await symlink(path(BLOCK + '/vda4'), path(ROOT + '/slaves/vda4'))
      await symlink(path(ROOT), path(TREE + '/devices/dm-0'))
      await check(run, put)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

test('probes the SSH destination and a single Btrfs LVM partition without scanning siblings', async () => {
  await sandbox((run, put) => {
    const result = run()
    expect(result[DISK_NAME]).toBe('vda')
    expect(result[DISK_BYTES]).toBe(256 * 2 ** 30)
    expect(result[SECTOR_BYTES]).toBe(512)
    put(BLOCK + '/vda/queue/logical_block_size', 4096)
    expect(run()).toEqual(['vda', 256 * 2 ** 30, 4096])
  })
})

test('direct root partition needs no volume group discovery', async () => {
  await sandbox((run) => {
    expect(
      run(`findmnt() { echo 'ext4 /dev/vda4'; }
           vgs() { return 1; }`)
    ).toEqual(['vda', 256 * 2 ** 30, 512])
  })
})

test('requires matching hostname and SSH local address and port', async () => {
  await sandbox((run) => {
    for (const fault of [
      'hostname() { echo node-b; }',
      'unset SSH_CONNECTION',
      "SSH_CONNECTION='192.0.2.10 55888 192.0.2.20 22'",
      "SSH_CONNECTION='192.0.2.20 55888 192.0.2.10 2200'"
    ]) {
      expect(() => run(fault)).toThrow('mismatch')
    }
  })
  expect(() => diskProbeScript("node-a'", SERVER, 22)).toThrow()
  expect(() => diskProbeScript('node-a', 'unknown', 22)).toThrow()
  expect(() => diskProbeScript('node-a', SERVER, 0)).toThrow()
})

test('refuses unknown mounts, multipath and a single LV backed by a multi-PV group', async () => {
  await sandbox((run, put) => {
    for (const fault of [
      "findmnt() { echo 'overlay overlay'; }",
      "findmnt() { echo 'ext4 /dev/vda4'; echo 'ext4 /dev/vdb4'; }",
      "findmnt() { echo 'unknown /dev/vda4'; }",
      'lsblk() { echo mpath; }',
      'vgs() { echo wrong 1; }',
      'vgs() { echo ' + GROUP + ' 2; }'
    ]) {
      expect(() => run(fault)).toThrow()
    }
    put(ROOT + '/dm/uuid', 'mpath-unknown')
    expect(() => run()).toThrow('unknown device mapper')
    put(ROOT + '/dm/uuid', 'LVM-' + GROUP + GROUP)
    put(ROOT + '/slaves/vdb4', 1)
    expect(() => run()).toThrow('ambiguous LVM')
  })
})

test('rejects additional disks and missing Btrfs members', async () => {
  await sandbox((run, put) => {
    put(BLOCK + '/vdb/device/type', 0)
    expect(() => run()).toThrow('multiple disks')
    put(TREE + '/devinfo/2/missing', 1)
    expect(() => run()).toThrow('multiple Btrfs devices')
  })
})

test('rejects invalid or ambiguous disk reports', () => {
  for (const report of [
    '',
    'vda 0 512',
    'vda 100 513',
    'vda 7 4096',
    'vda 9999999999999999 512',
    'vda 64 512\nvdb 64 512',
    '/dev/vda 64 512'
  ]) {
    expect(() => diskProbeResult(report)).toThrow()
  }
})

test('a flash pins the destination, boot and exact geometry across uploads', async () => {
  const id = 'a8c8bdd2-9b80-4d3c-aa28-6d3a09cf5b95',
    guard = (dev, bytes) =>
      sandboxPath(
        flashGuard('node-a', SERVER, 22, dev, bytes, 55 * 2 ** 30, id)
      ) + '\necho verified',
    target = guard('vda', 256 * 2 ** 30),
    fixture = `
cat() { [[ "$*" == /proc/sys/kernel/random/boot_id ]] && echo ${id}; }
findmnt() {
  case "$*" in
    *FSTYPE,SOURCE*) echo 'ext4 /dev/vda4' ;;
    *FSTYPE*) echo ext4 ;;
    *) echo /dev/vda4 ;;
  esac
}
lsblk() {
  case "$*" in
    *PKNAME*) echo vda ;;
    *MOUNTPOINTS*) echo / ;;
    *vda4) echo part ;;
    *) echo disk ;;
  esac
}
blockdev() { if [[ $1 == --getss ]]; then echo 512; else echo 274877906944; fi; }
`
  await sandbox((run, put) => {
    expect(run(fixture, target)).toBe('verified\n')
    for (const fault of [
      'cat() { echo other; }',
      'blockdev() { if [[ $1 == --getss ]]; then echo 512; else echo 273804165120; fi; }',
      'blockdev() { if [[ $1 == --getss ]]; then echo 512; else echo 275951648768; fi; }',
      'hostname() { echo node-b; }',
      "SSH_CONNECTION='192.0.2.20 55888 192.0.2.11 22'"
    ])
      expect(() => run(fixture + fault, target)).toThrow()
    expect(() => run(fixture, guard('vdb', 256 * 2 ** 30))).toThrow()
    expect(() => run(fixture, guard('vda', 255 * 2 ** 30))).toThrow()
    expect(() => guard('vda', 54 * 2 ** 30)).toThrow()
    expect(() => guard('vda\n', 256 * 2 ** 30)).toThrow()
    put(BLOCK + '/vdb/device/type', 0)
    expect(() => run(fixture, target)).toThrow('multiple disks')
  })
})
