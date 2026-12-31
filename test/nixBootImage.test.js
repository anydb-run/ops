import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmod,
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import read from '@1-/read'
import write from '@3-/write'
import { bootImageVerify, imageRelease } from '../nix/lib/disk/boot.js'

const AMD = 'x86_64-linux',
  ARM = 'aarch64-linux',
  LOOP = '/dev/loop999999',
  peImage = (machine) => {
    const data = Buffer.alloc(1024)
    data.write('MZ')
    data.writeUInt32LE(128, 0x3c)
    data.write('PE', 128)
    data.writeUInt16LE(machine, 132)
    data.writeUInt16LE(1, 134)
    data.writeUInt16LE(240, 148)
    data.writeUInt16LE(0x20b, 152)
    data.writeUInt32LE(512, 212)
    data.writeUInt16LE(10, 220)
    data.writeUInt32LE(16, 260)
    data.write('.text', 392)
    data.writeUInt32LE(512, 408)
    data.writeUInt32LE(512, 412)
    return data
  },
  fixture = async (check) => {
    const dir = await mkdtemp(join(tmpdir(), 'boot-image-')),
      mnt = join(dir, 'mnt'),
      top = join(dir, 'top')
    try {
      await mkdir(mnt)
      await mkdir(top)
      await check(dir, mnt, top)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
  menu = (generation) =>
    'menuentry "NixOS" {\n' +
    '  linux ($drive1)//kernels/kernel init=' +
    generation +
    '/init quiet\n' +
    '  initrd ($drive1)//kernels/initrd\n}\n',
  image = async (check) =>
    fixture(async (dir, mnt) => {
      const generation = join(dir, 'generation'),
        init = join(mnt, generation, 'init'),
        boot = join(mnt, 'boot'),
        esp = join(boot, 'efi'),
        fallback = join(esp, 'EFI/BOOT'),
        cfg = join(boot, 'grub/grub.cfg'),
        mounts = [mnt, join(mnt, 'nix'), boot, esp],
        source = ['loop-image /@root', 'loop-image /@nix'],
        run = (part_li, ...arg_li) => ({
          quiet: async () => {
            const cmd = part_li.join('?')
            if (cmd === 'findmnt --kernel -rn -o TARGET')
              return { stdout: mounts.join('\n') }
            if (cmd === 'findmnt -nro SOURCE,FSROOT -t btrfs -M ? --nofsroot') {
              const idx = mounts.indexOf(arg_li[0])
              if (idx !== 0 && idx !== 1)
                throw new Error('Unexpected mount query')
              return { stdout: source[idx] }
            }
            if (cmd !== 'bash --noprofile --norc -c ? boot-image ? ?')
              throw new Error('Unexpected command ' + cmd)
            const [script, system, target] = arg_li
            expect(system).toBe(generation)
            expect(target).toBe(boot)
            // Only the shared menu verifier runs. No maintenance commands are on PATH.
            const cmp =
                'cmp() { [[ "$2" == "$BOOT"/kernels/* && "$3" == "$GEN"/* ]] && "$CMP" "$@"; }\n',
              result = spawnSync(
                Bun.which('bash'),
                [
                  '--noprofile',
                  '--norc',
                  '-c',
                  cmp + script,
                  'boot-image',
                  system,
                  target
                ],
                {
                  cwd: dir,
                  env: {
                    PATH: './no-external-tools',
                    CMP: Bun.which('cmp'),
                    BOOT: boot,
                    GEN: generation
                  },
                  encoding: 'utf8'
                }
              )
            if (result.status !== 0) throw new Error(result.stderr)
          }
        }),
        verify = (arch = AMD) => bootImageVerify(run, mnt, arch, generation)
      for (const file of ['kernel', 'initrd']) {
        write(join(generation, file), file)
        write(join(boot, 'kernels', file), file)
      }
      write(init, 'system init')
      await chmod(init, 0o755)
      write(cfg, menu(generation))
      await mkdir(fallback, { recursive: true })
      await writeFile(join(fallback, 'BOOTX64.EFI'), peImage(0x8664))
      await check(
        verify,
        fallback,
        cfg,
        generation,
        boot,
        mounts,
        init,
        mnt,
        source
      )
    })

test('verifies the target EFI architecture and resolves init inside the mounted image', async () => {
  await image(
    async (verify, fallback, cfg, generation, boot, mounts, init, mnt) => {
      await verify(AMD)
      await expect(verify(ARM)).rejects.toThrow()
      await expect(verify('other-linux')).rejects.toThrow('architecture')
      write(join(fallback, 'BOOTAA64.EFI'), '')
      await expect(verify(ARM)).rejects.toThrow('EFI')
      for (const wrong of [peImage(0x8664), peImage(0xaa64).subarray(0, 132)]) {
        await writeFile(join(fallback, 'BOOTAA64.EFI'), wrong)
        await expect(verify(ARM)).rejects.toThrow('EFI')
      }
      await writeFile(join(fallback, 'BOOTAA64.EFI'), peImage(0xaa64))
      await verify(ARM)
      await chmod(init, 0o644)
      await expect(verify()).rejects.toThrow('init')
      await rm(init)
      await symlink('/nix/store/image-init', init)
      await expect(verify()).rejects.toThrow()
      const real = join(mnt, 'nix/store/image-init')
      write(real, 'init')
      await chmod(real, 0o755)
      await verify()
      mounts.pop()
      await expect(verify()).rejects.toThrow('mount')
    }
  )
})

test('rejects absent, wrong or foreign Nix subvolumes and linked init parents', async () => {
  await image(
    async (
      verify,
      fallback,
      cfg,
      generation,
      boot,
      mounts,
      init,
      mnt,
      source
    ) => {
      const nix = mounts.splice(1, 1)[0]
      await expect(verify()).rejects.toThrow('mount')
      mounts.splice(1, 0, nix)
      for (const bad of [
        'loop-image /@root',
        'other /@nix',
        'loop-image /@nix\nother /@nix'
      ]) {
        source[1] = bad
        await expect(verify()).rejects.toThrow('@nix')
      }
      source[1] = 'loop-image /@nix'
      const outside = join(dirname(mnt), 'outside')
      await rename(dirname(init), outside)
      await symlink(outside, dirname(init))
      await expect(verify()).rejects.toThrow('init parent')
      await rm(dirname(init))
      await mkdir(dirname(init))
      await symlink('/nix/store/linked/init', init)
      await mkdir(join(mnt, 'nix/store'), { recursive: true })
      await symlink(outside, join(mnt, 'nix/store/linked'))
      await expect(verify()).rejects.toThrow('init parent')
    }
  )
})

test('requires a complete PE32+ EFI application header and section table', async () => {
  await image(async (verify, fallback) => {
    const file = join(fallback, 'BOOTX64.EFI')
    for (const [offset, value] of [
      [134, 0],
      [134, 20],
      [148, 0],
      [148, 112],
      [148, 1024],
      [152, 0x10b],
      [220, 3],
      [212, 431],
      [212, 1025]
    ]) {
      const image = peImage(0x8664)
      image.writeUInt16LE(value, offset)
      await writeFile(file, image)
      await expect(verify()).rejects.toThrow('EFI')
    }
    await writeFile(file, peImage(0x8664).subarray(0, 431))
    await expect(verify()).rejects.toThrow('EFI')
  })
})

test('matches the exact generation and both payloads in one GRUB entry', async () => {
  await image(async (verify, fallback, cfg, generation, boot) => {
    const good = menu(generation)
    for (const invalid of [
      menu('/nix/store/previous'),
      good.replace('initrd ($drive1)//kernels/initrd', ''),
      good.replace('  initrd', '}\nmenuentry "Old" {\n  initrd'),
      good.replace('linux ', 'linuxefi '),
      good.replace('kernels/kernel', 'kernels/../kernels/kernel'),
      good.replace('kernels/kernel', 'kernels/absent')
    ]) {
      write(cfg, invalid)
      await expect(verify()).rejects.toThrow()
    }
    write(cfg, good.replaceAll('($drive1)//', '/'))
    await verify()
    for (const file of ['kernel', 'initrd']) {
      const path = join(boot, 'kernels', file)
      for (const bad of ['', 'different']) {
        write(path, bad)
        await expect(verify()).rejects.toThrow('GRUB')
      }
      write(path, file)
    }
  })
})

const release = async (fault = '') =>
  fixture(async (dir, mnt, top) => {
    const log = [],
      raw = join(dir, 'image.raw'),
      run = (part_li, ...arg_li) => ({
        quiet: async () => {
          const cmd = part_li.join('?')
          log.push(cmd)
          if (cmd === fault) throw new Error('Injected ' + fault)
          switch (cmd) {
            case 'findmnt --kernel -rn -o TARGET':
              if (log.length === 1)
                return { stdout: '/\n' + mnt + '\n' + mnt + '/boot\n' }
              if (fault === 'remaining')
                return { stdout: '/\n' + mnt + '/boot\n' }
              return { stdout: '/\n' }
            case 'umount -R ?':
              expect(arg_li).toEqual([mnt])
              return
            case 'losetup -d ?':
              expect(arg_li).toEqual([LOOP])
              return
            case 'losetup -j ?':
              expect(arg_li).toEqual([raw])
              return {
                stdout: fault === 'busy' || log.length === 6 ? LOOP : ''
              }
            default:
              throw new Error('Unexpected command ' + cmd)
          }
        }
      }),
      finish = () =>
        imageRelease(run, [mnt, top], LOOP, raw, async () => {
          log.push('vg')
          if (fault === 'vg') throw new Error('Injected volume error')
        })
    if (fault === 'nonempty') write(join(mnt, 'leftover'), 'keep')
    if (fault) {
      await expect(finish()).rejects.toThrow()
      if (fault === 'nonempty')
        expect(await read(join(mnt, 'leftover'))).toBe('keep')
      if (
        [
          'nonempty',
          'remaining',
          'umount -R ?',
          'findmnt --kernel -rn -o TARGET'
        ].includes(fault)
      ) {
        expect(log).not.toContain('vg')
        expect(log).not.toContain('losetup -d ?')
      }
      if (fault === 'vg') expect(log).toContain('losetup -d ?')
      return
    }
    await finish()
    expect(log).toEqual([
      'findmnt --kernel -rn -o TARGET',
      'umount -R ?',
      'findmnt --kernel -rn -o TARGET',
      'vg',
      'losetup -d ?',
      'losetup -j ?',
      'losetup -j ?'
    ])
  })

test('requires detached mounts, a closed volume and confirmed loop removal', async () => {
  await release()
  for (const fault of [
    'findmnt --kernel -rn -o TARGET',
    'umount -R ?',
    'remaining',
    'nonempty',
    'vg',
    'losetup -d ?',
    'losetup -j ?',
    'busy'
  ]) {
    await release(fault)
  }
})
