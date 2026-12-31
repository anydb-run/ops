import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import read from '@1-/read'
import write from '@3-/write'

const ID = '1234567890abcdef1234567890abcdef',
  OLD = 'fedcba0987654321fedcba0987654321',
  MARK = 'var/lib/disk-compact.done',
  STATUS = 0,
  KERNEL = 'linux-7.4-bzImage',
  INITRD = 'initrd-linux-7.4-initrd',
  LINUX =
    'linux ($drive1)//kernels/' +
    KERNEL +
    ' init=./nix/store/current/init quiet',
  RAM = 'initrd ($drive1)//kernels/' + INITRD,
  menu = (linux = LINUX, ram = RAM) =>
    'menuentry "Linux" {\n  ' + linux + '\n  ' + ram + '\n}\n',
  // Disable external commands. The filesystem helpers only touch the
  // fixed fixture paths below, never paths supplied by the production script.
  STUB = `
step() {
  echo "step $1"
  [[ "$fault" != "$1" ]]
}
mountpoint() { step "mountpoint-$2"; }
mount() {
  if [[ "$2" == remount,* ]]; then step remount; return; fi
  step mount || return 1
  echo "mounted $3"
  [[ "$4" == "./run/disk-compact/$INVOCATION_ID" ]] || return 1
  case "$INVOCATION_ID" in ${ID}|${OLD}) ;; *) return 1 ;; esac
  local target=../../nix
  case "$fault" in
    wrong|link|missing) target=../$fault ;;
  esac
  "$LN" -s "$target" "./run/disk-compact/$INVOCATION_ID"
}
findmnt() {
  if [[ "$*" == '-nro SOURCE,FSROOT -t btrfs -M / --nofsroot' ]]; then
    case "$fault" in
      plain) echo './dev/vda4 /@root' ;;
      changed-device) if (( count )); then echo './dev/dm-8 /@root'; return; fi; echo './dev/dm-7 /@root' ;;
      *) echo './dev/mapper/vg0-root /@root' ;;
    esac
    [[ "$fault" != root-fail ]]
    return
  fi
  if [[ "$*" == '-nro SOURCE,FSROOT -t btrfs -M ./nix --nofsroot' ]]; then
    case "$fault" in
      plain) echo './dev/vda4 /@nix' ;;
      different) echo './dev/dm-8 /@nix' ;;
      wrong-subvolume) echo './dev/dm-7 /@home' ;;
      ambiguous) echo './dev/dm-7 /@nix'; echo './dev/dm-7 /@nix' ;;
      label) echo './dev/disk/by-label/NIXOS /@nix' ;;
      vanished) return 1 ;;
      changed-device) if (( count )); then echo './dev/dm-8 /@nix'; return; fi; echo './dev/dm-7 /@nix' ;;
      *) echo './dev/dm-7 /@nix' ;;
    esac
    [[ "$fault" != nix-fail ]]
    return
  fi
  [[ "$*" == "-nrR -M ./run/disk-compact/$INVOCATION_ID -o FSTYPE,FSROOT" ]] || return 1
  case "$fault" in
    submount) echo 'btrfs /@nix'; echo 'btrfs /@var_lib' ;;
    other) echo 'btrfs /@root' ;;
    probe) echo 'btrfs /@nix'; return 1 ;;
    *) echo 'btrfs /@nix' ;;
  esac
}
lsattr() {
  [[ "$*" == "-d ./run/disk-compact/$INVOCATION_ID/store" ]] || return 1
  if [[ "$fault" == nocow ]]; then echo "-------C----- $2"; else echo "------------- $2"; fi
  [[ "$fault" != attr ]]
}
umount() { step umount; }
mkdir() {
  [[ "$3" == "./run/disk-compact/$INVOCATION_ID" && ! -e "$3" ]] && step mkdir
}
rmdir() {
  case "$INVOCATION_ID" in ${ID}|${OLD}) ;; *) return 1 ;; esac
  "$RM" -f "./run/disk-compact/$INVOCATION_ID"
  step rmdir
}
remove_cnt=0
rm() {
  remove_cnt=$((remove_cnt + 1))
  step "remove$remove_cnt" || return 1
  if [[ "$*" == *disk-compact.done.fixture* ]]; then
    "$RM" -f ./var/lib/disk-compact.done.fixture
  fi
}
mktemp() { [[ "$fault" != mktemp ]] && echo ./var/lib/disk-compact.done.fixture; }
mv() {
  step publish || return 1
  [[ "$*" == *" ./var/lib/disk-compact.done.fixture ./var/lib/disk-compact.done" ]] || return 1
  "$MV" ./var/lib/disk-compact.done.fixture ./var/lib/disk-compact.done
}
readlink() {
  case "$2" in
    ./run/current-system) echo ./nix/store/current ;;
    ./dev/mapper/vg0-root|./dev/dm-7|./dev/disk/by-label/NIXOS)
      echo ./dev/dm-7
      [[ "$fault" != resolve-fail ]] ;;
    ./dev/dm-8|./dev/vda4) echo "$2" ;;
    *) return 1 ;;
  esac
}
test() {
  [[ "$1" == -b && ( "$2" == ./dev/dm-[78] || "$2" == ./dev/vda4 ) && "$fault" != nonblock ]]
}
cmp() {
  [[ "$2" == ./boot/kernels/* && "$3" == ./nix/store/current/* ]] &&
    "$CMP" "$@"
}
uname() { echo "$machine"; [[ "$fault" != uname ]]; }
mock_switch() {
  [[ "$1" == boot ]] && step boot || return 1
  if [[ "$fault" == changed ]]; then "$RM" -f ./nix/var/nix/profiles/system; fi
}
nix-env() {
  [[ "$*" == '--profile ./nix/var/nix/profiles/system --delete-generations +2' ]] &&
    step profiles
}
nix-collect-garbage() { step gc; }
nix-store() { step optimise; }
btrfs() { echo "btrfs $*"; step btrfs; }
duperemove() {
  echo "duperemove $*"
  step dedup || return 1
  case "$fault" in
    partial) echo 'Dedupe ioctl returned FAILURE: Invalid argument' >&2 ;;
    failure) printf 'FAILURE' ;;
    ioctl) echo 'Dedupe ioctl: Invalid argument' >&2 ;;
    einval-only)
      echo 'Dedupe ioctl returned FAILURE: Invalid argument' >&2
      echo 'Dedupe ioctl: Invalid argument' >&2
      echo 'fideduperange: EINVAL' >&2
      ;;
    mixed-err)
      echo 'Dedupe ioctl returned FAILURE: Invalid argument' >&2
      echo 'Dedupe ioctl returned FAILURE: Input/output error' >&2
      echo 'Dedupe ioctl error 5 (EIO)' >&2
      ;;
  esac
  return 0
}
systemd-tmpfiles() { step tmpfiles; }
fstrim() { step trim; }
ls() { step ls; }
compsize() { echo "compsize $*"; step compsize; }
count=0
df() { count=$((count + 1)); step "df$count"; }
`,
  fixture = async (check) => {
    const dir = await mkdtemp(join(tmpdir(), 'compact-fixture-')),
      daily = await read('./nix/mod/gc.nix'),
      pre_start = daily.match(/(guard_generations [^\n]+)/)[1],
      shared = await read('./nix/mod/gc-boot.sh'),
      compact = await read('./nix/mod/disk-compact.sh'),
      sandbox = (script) =>
        (shared + '\n' + script)
          .replaceAll(
            '/run/current-system/bin/switch-to-configuration',
            'mock_switch'
          )
          .replaceAll(
            /(?<![a-zA-Z0-9/.])\/(run|boot|var|home|root|opt|etc|dev|nix)\b/g,
            './$1'
          ),
      marker = join(dir, MARK),
      cfg = join(dir, 'boot/grub/grub.cfg'),
      run = (fault = '', id = ID, machine = 'x86_64', daily_gc = false) => {
        const script = sandbox(
            daily_gc ? pre_start + '\nnix-collect-garbage' : compact
          ),
          { status, stdout, stderr } = spawnSync(
            Bun.which('bash'),
            ['--noprofile', '--norc', '-s'],
            {
              cwd: dir,
              input: STUB + script,
              env: {
                PATH: './no-external-tools',
                LN: Bun.which('ln'),
                RM: Bun.which('rm'),
                MV: Bun.which('mv'),
                CMP: Bun.which('cmp'),
                INVOCATION_ID: id,
                fault,
                machine
              },
              encoding: 'utf8'
            }
          )
        return [status, stdout, stderr]
      }
    try {
      write(cfg, menu())
      write(join(dir, 'boot/kernels', KERNEL), 'kernel')
      write(join(dir, 'boot/kernels', INITRD), 'ramdisk')
      write(join(dir, 'nix/store/current/kernel'), 'kernel')
      write(join(dir, 'nix/store/current/initrd'), 'ramdisk')
      write(join(dir, 'nix/store/current/init'), 'init')
      write(join(dir, 'nix/var/nix/profiles/fixture'), '')
      write(join(dir, 'run/disk-compact/fixture'), '')
      write(join(dir, 'run/wrong/store/fixture'), '')
      write(join(dir, 'run/link/fixture'), '')
      write(join(dir, 'run/missing/fixture'), '')
      await symlink('../../nix/store', join(dir, 'run/link/store'))
      await symlink('../nix/store/current', join(dir, 'run/current-system'))
      await symlink(
        '../../../store/current',
        join(dir, 'nix/var/nix/profiles/system')
      )
      write(join(dir, 'boot/efi/EFI/BOOT/BOOTX64.EFI'), 'efi')
      write(join(dir, 'var/lib/fixture'), '')
      await check(run, marker, cfg, dir)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

test('updates boot before GC and publishes only after final checks', async () => {
  await fixture(async (run, marker) => {
    const [status, stdout] = run()
    expect(status).toBe(0)
    const order = [
      'boot',
      'profiles',
      'gc',
      'optimise',
      'umount',
      'df2',
      'publish'
    ]
    let previous = -1
    for (const key of order) {
      const pos = stdout.indexOf('step ' + key + '\n')
      expect(pos).toBeGreaterThan(previous)
      previous = pos
    }
    expect(await read(marker)).toBe(ID + '\n')
    expect(run('', OLD)[STATUS]).toBe(0)
    expect(await read(marker)).toBe(OLD + '\n')
  })
})

test('rejects unsuccessful or stale boot updates before GC', async () => {
  await fixture(async (run, marker, cfg, dir) => {
    for (const fault of [
      'boot',
      'profiles',
      'uname',
      'mountpoint-./boot',
      'mountpoint-./boot/efi'
    ]) {
      const [status, stdout] = run(fault)
      expect(status).not.toBe(0)
      expect(stdout).not.toContain('step gc')
      expect(existsSync(marker)).toBe(false)
    }
    expect(run('', ID, 'aarch64')[STATUS]).not.toBe(0)
    write(join(dir, 'boot/efi/EFI/BOOT/BOOTAA64.EFI'), 'arm-efi')
    expect(run('', ID, 'aarch64')[STATUS]).toBe(0)
    write(cfg, 'linux /vmlinuz init=/previous/init\n')
    const [stale, log] = run('', OLD)
    expect(stale).not.toBe(0)
    expect(log).not.toContain('step gc')
    expect(await read(marker)).toBe(ID + '\n')
  })
})

test('a failed retry cannot replace an earlier completion marker', async () => {
  await fixture(async (run, marker) => {
    write(marker, OLD + '\n')
    for (const fault of [
      'gc',
      'optimise',
      'mkdir',
      'mount',
      'umount',
      'rmdir',
      'remove1',
      'remove2',
      'df2',
      'mktemp',
      'publish'
    ]) {
      expect(run(fault)[STATUS]).not.toBe(0)
      expect(await read(marker)).toBe(OLD + '\n')
      expect(existsSync(marker + '.fixture')).toBe(false)
    }
    for (const id of ['', 'invalid', ID + '0']) {
      const [status, stdout] = run('', id)
      expect(status).not.toBe(0)
      expect(stdout).not.toContain('step profiles')
      expect(await read(marker)).toBe(OLD + '\n')
    }
  })
})

test('optional maintenance warns and leaves a fresh completion marker', async () => {
  await fixture(async (run, marker) => {
    for (const fault of [
      'remount',
      'btrfs',
      'dedup',
      'tmpfiles',
      'trim',
      'compsize'
    ]) {
      write(marker, '')
      const [status, , stderr] = run(fault)
      expect(status).toBe(0)
      expect(stderr).toContain('warning')
      expect(await read(marker)).toBe(ID + '\n')
    }
  })
})

test('daily GC and compaction check one complete matching menu entry before pruning', async () => {
  const daily = await read('./nix/mod/gc.nix'),
    storage = await read('./nix/mod/storage.nix')
  expect(daily).toContain('builtins.readFile ./gc-boot.sh')
  expect(daily).not.toContain('--delete-older-than')
  expect(daily).not.toContain('postStop')
  expect(storage).toContain('builtins.readFile ./gc-boot.sh')
  await fixture(async (run, marker, cfg, dir) => {
    for (const daily_gc of [true, false]) {
      const verify = (fault = '') => run(fault, ID, 'x86_64', daily_gc),
        rejected = (fault = '') => {
          const [status, stdout] = verify(fault)
          expect(status).not.toBe(0)
          expect(stdout).not.toContain('step profiles')
          expect(stdout).not.toContain('step gc')
        }
      for (const bad of [
        menu(LINUX, ''),
        menu(LINUX, '') + menu('linux /old init=/old/init'),
        menu(LINUX, '') + RAM + '\n',
        menu(LINUX + ' init=/old/init'),
        menu(LINUX.replace('current', 'previous')),
        menu(LINUX.replace(KERNEL, 'missing')),
        menu(LINUX, RAM.replace(INITRD, 'missing')),
        menu(LINUX, RAM.replace(INITRD, KERNEL)),
        menu(LINUX.replace(KERNEL, INITRD)),
        menu(LINUX.replace(KERNEL, '../' + KERNEL)),
        menu().replace('}\n', '')
      ]) {
        write(cfg, bad)
        rejected()
      }
      write(cfg, menu().replaceAll('($drive1)//', '/'))
      for (const file of [KERNEL, INITRD]) {
        const path = join(dir, 'boot/kernels', file),
          original = await read(path)
        for (const bad of ['', 'stale']) {
          write(path, bad)
          rejected()
        }
        write(path, original)
      }
      rejected('boot')
      const [status, log] = verify()
      expect(status).toBe(0)
      expect(log).toContain('step boot\nstep profiles\nstep gc')
      if (daily_gc) expect(existsSync(marker)).toBe(false)
    }
  })
})

test('refuses to prune a different system profile even after an activation race', async () => {
  await fixture(async (run) => {
    for (const fault of ['changed', '']) {
      const [status, log] = run(fault)
      expect(status).not.toBe(0)
      expect(log).not.toContain('step profiles')
      expect(log).not.toContain('step gc')
      expect(log.includes('step boot')).toBe(fault === 'changed')
    }
  })
})

test('a new private mount ignores a previous interrupted invocation', async () => {
  const storage = await read('./nix/mod/storage.nix')
  expect(storage).toContain('PrivateMounts = true;')
  expect(storage).toContain('RuntimeDirectory = "disk-compact";')
  await fixture(async (run, marker, cfg, dir) => {
    const old = join(dir, 'run/disk-compact', OLD, 'leftover')
    const [status, log] = run('umount', OLD)
    expect(status).not.toBe(0)
    expect(log).toContain('step umount')
    write(old, 'untouched')
    expect(run('', ID)[STATUS]).toBe(0)
    expect(await read(marker)).toBe(ID + '\n')
    expect(await read(old)).toBe('untouched')
  })
})

test('limits recursive maintenance to the verified private Nix store', async () => {
  await fixture(async (run) => {
    const [status, log] = run(),
      store = './run/disk-compact/' + ID + '/store'
    expect(status).toBe(0)
    expect(
      log
        .split('\n')
        .filter((line) =>
          /^(compsize |duperemove |btrfs filesystem )/.test(line)
        )
    ).toEqual([
      'compsize -x ' + store,
      'btrfs filesystem defragment -r -czstd ' + store,
      'duperemove -rdh --io-threads=2 --cpu-threads=2 --hashfile=./var/cache/duperemove.' +
        ID +
        '.hash ' +
        store,
      'compsize -x ' + store
    ])
  })
})

test('refuses unverified or NoCOW targets without suppressing native Nix optimisation', async () => {
  await fixture(async (run, marker) => {
    for (const fault of [
      'submount',
      'other',
      'probe',
      'wrong',
      'link',
      'missing',
      'nocow',
      'attr'
    ]) {
      write(marker, OLD + '\n')
      const [status, log, err] = run(fault)
      expect(status).toBe(0)
      expect(log).toContain('step optimise')
      expect(log).not.toMatch(/compsize |duperemove |btrfs filesystem /)
      expect(err).toContain('warning')
      expect(await read(marker)).toBe(ID + '\n')
    }
  })
})

test('reports failed extent deduplication even with a successful tool exit', async () => {
  await fixture(async (run, marker) => {
    const [clean_status, , clean_err] = run()
    expect(clean_status).toBe(0)
    expect(clean_err).not.toContain('warning: duperemove')
    for (const [fault, marker_text, summary] of [
      ['partial', 'FAILURE', 'einval=1 other_error=0'],
      ['failure', 'FAILURE', 'einval=0 other_error=1'],
      ['ioctl', 'Invalid argument', 'einval=1 other_error=0'],
      ['einval-only', 'EINVAL', 'einval=3 other_error=0'],
      ['mixed-err', 'Input/output error', 'einval=1 other_error=2']
    ]) {
      write(marker, OLD + '\n')
      const [status, log, err] = run(fault)
      expect(status).toBe(0)
      expect(log + err).toContain(marker_text)
      expect(err).toContain(
        'disk-compact warning: duperemove summary ' + summary
      )
      expect(err).toContain('warning: duperemove failed')
      expect(await read(marker)).toBe(ID + '\n')
    }
  })
})

test('mounts only the live root device and refuses ambiguous sources before remount', async () => {
  await fixture(async (run, marker) => {
    const [ok, log] = run()
    expect(ok).toBe(0)
    expect(log).toContain('mounted ./dev/dm-7\n')
    const [plain, plain_log] = run('plain')
    expect(plain).toBe(0)
    expect(plain_log).toContain('mounted ./dev/vda4\n')
    for (const fault of [
      'different',
      'wrong-subvolume',
      'ambiguous',
      'label',
      'vanished',
      'root-fail',
      'nix-fail',
      'resolve-fail',
      'nonblock',
      'changed-device'
    ]) {
      write(marker, OLD + '\n')
      const [status, stdout] = run(fault)
      expect(status, fault).not.toBe(0)
      expect(stdout).not.toContain('step mount\n')
      if (fault !== 'changed-device') {
        expect(stdout).not.toContain('step remount')
        expect(stdout).not.toContain('step gc')
      }
      expect(await read(marker)).toBe(OLD + '\n')
    }
  })
})
