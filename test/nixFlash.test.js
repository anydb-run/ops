import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FLASH_SH, diskCheck } from '../nix/setup/lib/dd.js'

const probe = (overrides = '') =>
  spawnSync(
    'bash',
    [
      '-c',
      `
findmnt() { if [[ "$*" == *FSTYPE* ]]; then echo ext4; else echo /dev/sda2; fi; }
readlink() { echo /dev/sda2; }
lsblk() {
  case "$*" in
    *PKNAME*) echo sda ;;
    *MOUNTPOINTS*) printf '/\\n/boot/efi\\n' ;;
    *sda2) echo part ;;
    *) echo disk ;;
  esac
}
blockdev() { if [[ $1 == --getss ]]; then echo 512; else echo 268435456000; fi; }
${overrides}
${diskCheck(250 * 2 ** 30)}
`
    ],
    { encoding: 'utf8' }
  )

test('verify root disk identity, size, sector and mounts before upload and flash', () => {
  expect(probe().stdout).toBe('sda\n')
  expect(probe().status).toBe(0)
  for (const fault of [
    'findmnt() { echo btrfs; }',
    'lsblk() { echo lvm; }',
    'lsblk() { case "$*" in *PKNAME*) printf "sda\\nsdb\\n";; *) echo part;; esac; }',
    'blockdev() { echo 4096; }',
    'blockdev() { echo 512; }',
    'lsblk() { case "$*" in *PKNAME*) echo sda;; *MOUNTPOINTS*) echo /data;; *sda2) echo part;; *) echo disk;; esac; }'
  ])
    expect(probe(fault).status, fault).toBe(1)
  expect(() => diskCheck(NaN)).toThrow()
})

// Only shell builtins and sandbox files are reachable from the flash script.
const flash = async (fault = '', check = false) => {
  const dir = await mkdtemp(join(tmpdir(), 'nix-flash-')),
    script = FLASH_SH.replaceAll('/dev/shm/busybox', 'busybox')
      .replaceAll('/dev/shm/zstd', 'zstd')
      .replaceAll('/dev/', './dev-')
      .replaceAll('/proc/', './')
      .replaceAll('/run/', './')
  try {
    expect(script).not.toMatch(/\/(dev|proc|run)\//)
    const result = spawnSync(
      'bash',
      [
        '-c',
        `
PATH=./no-external-tools
printf 'Filename Type Size Used Priority\\n' > swaps
printf 'partition / ext4 rw,relatime 0 0\\n' > mounts
: > calls
: > sysrq-trigger
zstd() {
  [[ "$*" == '-dc ./dev-shm/nix.raw.zst' ]] || return 1
  printf 'raw\\n'
}
remount() {
  printf 'partition / ext4 ro,relatime 0 0\\nboot /boot ext4 ro 0 0\\nesp /boot/efi vfat ro 0 0\\n' > mounts
}
busybox() {
  echo "$*" >> calls
  case "$1" in
    sleep) if [[ $(<sysrq-trigger) == u ]]; then remount; fi ;;
    swapoff) [[ "$2" == -a && $fault != swapoff ]] ;;
    sync) [[ $fault != presync && ( $fault != sync || ! -f dev-disk ) ]] ;;
    dd)
      local dest=\${2#of=}
      [[ "$3 $4" == 'bs=4M conv=fsync' ]] || return 1
      local data
      read -r data || [[ $data == x ]] || return 1
      echo "$data" > "$dest"
      [[ $fault != write ]] ;;
    rm) : ;;
    reboot) : ;;
    *) return 1 ;;
  esac
}
fault=''
${fault}
(
  set -- ${check ? '' : 'disk'}
  ${script}
)
status=$?
echo "sysrq=$(<sysrq-trigger)"
echo "calls=$(<calls)"
if [[ -f dev-disk ]]; then echo "disk=$(<dev-disk)"; fi
exit "$status"
`
      ],
      { cwd: dir, encoding: 'utf8' }
    )
    return [result.status, result.stdout, result.stderr]
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('checks RAM tools without touching swap or the disk', async () => {
  const [status, out, err] = await flash('', true)
  expect(status, err).toBe(0)
  expect(out).toContain('dd of=./nix-flash-probe-')
  expect(out).not.toContain('swapoff')
  expect(out).not.toContain('dev-disk')
  expect(out).toContain('sysrq=\n')
  const [bad, , reason] = await flash('fault=write', true)
  expect(bad).toBe(1)
  expect(reason).toContain('dd fsync probe')
})

test('reboots only after read-only remount, image write and sync', async () => {
  const [status, out, err] = await flash()
  expect(status, err).toBe(0)
  expect(out).toContain('sysrq=b\n')
  expect(out).toContain(
    'swapoff -a\nsync\nsleep 1\ndd of=./dev-disk bs=4M conv=fsync\nsync\n'
  )
  expect(out).toContain('disk=raw')
})

test('requires swap removal, sync and read-only mounts before writing', async () => {
  for (const [fault, stage] of [
    ['fault=swapoff', 'swapoff'],
    ['echo active >> swaps', 'swap still active'],
    ['fault=presync', 'pre-write sync'],
    [
      'echo() { if [[ $* == u ]]; then return 1; fi; builtin echo "$@"; }',
      'read-only remount request'
    ],
    ['remount() { :; }', 'read-only remount timeout'],
    [
      'remount() { printf "root / ext4 ro 0 0\\nboot /boot ext4 rw 0 0\\n" > mounts; }',
      'read-only remount timeout'
    ],
    [
      'remount() { printf "root / ext4 ro 0 0\\nesp /boot/efi vfat rw 0 0\\n" > mounts; }',
      'read-only remount timeout'
    ]
  ]) {
    const [status, out, err] = await flash(fault)
    expect(status, fault).toBe(1)
    expect(err).toContain(stage)
    expect(out).not.toContain('dd of=')
    expect(out).not.toContain('sysrq=b')
    expect(out).not.toContain('reboot -f')
  }
})

test('never reboots on a failed decoder, write, fsync or final sync', async () => {
  for (const [fault, stage] of [
    ['zstd() { echo partial; return 9; }', 'decompression'],
    ['fault=write', 'disk write or fsync'],
    ['fault=sync', 'post-write sync']
  ]) {
    const [status, out, err] = await flash(fault)
    expect(status, fault).toBe(1)
    expect(err).toContain(stage)
    expect(out).toContain('dd of=./dev-disk')
    expect(out).toContain('sysrq=u\n')
    expect(out).not.toContain('reboot -f')
  }
})
