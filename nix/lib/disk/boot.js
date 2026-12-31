import read from '@1-/read'
import { lstat, readFile, readlink, rmdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { sleep } from 'bun'

const EFI = new Map([
    ['x86_64-linux', ['BOOTX64.EFI', 0x8664]],
    ['aarch64-linux', ['BOOTAA64.EFI', 0xaa64]]
  ]),
  efiVerify = async (esp, [name, machine]) => {
    const path = join(esp, 'EFI/BOOT', name)
    if (!(await lstat(path)).isFile()) throw new Error('Invalid EFI fallback')
    // The DOS stub points to the PE signature followed by the COFF machine ID.
    const data = await readFile(path),
      pe = data.length >= 64 ? data.readUInt32LE(0x3c) : 0
    if (
      pe < 64 ||
      pe > data.length - 24 ||
      data.readUInt16LE(0) !== 0x5a4d ||
      data.readUInt32LE(pe) !== 0x4550 ||
      data.readUInt16LE(pe + 4) !== machine
    )
      throw new Error('Invalid EFI fallback for ' + name)
    // PE32+ has a 112-byte fixed optional header before its data directories.
    const count = data.readUInt16LE(pe + 6),
      size = data.readUInt16LE(pe + 20),
      optional = pe + 24,
      end = optional + size + count * 40
    if (
      !count ||
      size < 112 ||
      end > data.length ||
      data.readUInt16LE(optional) !== 0x20b ||
      data.readUInt16LE(optional + 68) !== 10 ||
      112 + 8 * data.readUInt32LE(optional + 108) > size
    )
      throw new Error('Invalid EFI application headers for ' + name)
    const headers = data.readUInt32LE(optional + 60)
    if (headers < end || headers > data.length)
      throw new Error('Invalid EFI section table for ' + name)
  },
  mountLi = async (run) => {
    const { stdout } = await run`findmnt --kernel -rn -o TARGET`.quiet()
    if (!stdout.trim()) throw new Error('Missing mount table')
    return stdout.trimEnd().split('\n')
  },
  loopDetach = async (run, loop, raw_path) => {
    await run`losetup -d ${loop}`.quiet()
    // Linux may report success while the device is pending lazy removal.
    for (let attempt = 0; ; ++attempt) {
      const { stdout } = await run`losetup -j ${raw_path}`.quiet()
      if (!stdout.trim()) break
      if (attempt >= 20) throw new Error('Boot image loop still attached')
      await sleep(100)
    }
  },
  initVerify = async (mnt, generation) => {
    // Absolute links in the image refer to its own store, not the builder's.
    let path = join(generation, 'init')
    for (let depth = 0; depth < 40; ++depth) {
      // Refuse a linked ancestor before looking up the next path component.
      let parent = mnt
      for (const part of dirname(path).split('/')) {
        if (part) parent = join(parent, part)
        if (!(await lstat(parent)).isDirectory())
          throw new Error('Invalid init parent in boot image')
      }
      const image = join(mnt, path),
        info = await lstat(image)
      if (!info.isSymbolicLink()) {
        if (info.isFile() && info.size && (info.mode & 0o111) !== 0) return
        break
      }
      path = resolve(dirname(path), await readlink(image))
      if (!path.startsWith('/nix/store/')) break
    }
    throw new Error('Invalid init in boot image')
  }

export const bootImageVerify = async (run, mnt, target_sys, generation) => {
    const efi = EFI.get(target_sys)
    if (!efi) throw new Error('Unknown boot image architecture')
    const boot = join(mnt, 'boot'),
      esp = join(boot, 'efi'),
      nix = join(mnt, 'nix'),
      mounts = await mountLi(run)
    if (![mnt, boot, esp, nix].every((dir) => mounts.includes(dir)))
      throw new Error('Missing boot image mount')
    // A store left on @root is hidden once the installed system mounts @nix.
    const source = async (dir) =>
        (
          await run`findmnt -nro SOURCE,FSROOT -t btrfs -M ${dir} --nofsroot`.quiet()
        ).stdout.trim(),
      root = /^(\S+) \/@root$/.exec(await source(mnt))
    if (!root || (await source(nix)) !== root[1] + ' /@nix')
      throw new Error('Missing separate @nix mount on the image root device')
    await efiVerify(esp, efi)
    const cfg = await read(join(boot, 'grub/grub.cfg'))
    if (cfg.includes('linuxefi '))
      throw new Error('EFI-only linuxefi directive')
    await initVerify(mnt, generation)
    const script =
      (await read(join(import.meta.dirname, '../../mod/gc-boot.sh'))) +
      '\nboot_menu "$1" "$2"'
    await run`bash --noprofile --norc -c ${script} boot-image ${generation} ${boot}`.quiet()
  },
  imageRelease = async (run, dir_li, loop, raw_path, closeVolume) => {
    if (!/^\/dev\/loop[0-9]+$/.test(loop)) throw new Error('Invalid image loop')
    const mounted = await mountLi(run)
    for (const dir of dir_li) {
      if (mounted.includes(dir)) await run`umount -R ${dir}`.quiet()
    }
    const remaining = await mountLi(run)
    for (const dir of dir_li) {
      if (remaining.some((path) => path === dir || path.startsWith(dir + '/')))
        throw new Error('Boot image still mounted')
      await rmdir(dir)
    }
    try {
      await closeVolume()
    } finally {
      await loopDetach(run, loop, raw_path)
    }
  }
