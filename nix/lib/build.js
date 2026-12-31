import { bootImageVerify, imageRelease } from './disk/boot.js'
import { imageFormat } from './disk/image.js'
import { imageSizeBytes } from './disk/plan.js'
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  stat
} from 'node:fs/promises'
import { join } from 'node:path'
import { env, pid } from 'node:process'
import { HOST_NAME } from 'lib/host/flat.js'
import $ from 'lib/zx.js'
import { sha256File } from './hash.js'
import {
  flakeRef,
  nixBuild,
  nixBuildOne,
  nixEvalJson,
  nixEvalRaw,
  nixPathSize
} from './nix.js'
import { DIR_NIX, SSH_KEY, SSH_PUB } from './path.js'

const IMG_DIR = '/tmp/nix-img',
  MNT_BASE = '/tmp/nix-mnt',
  grubDevicesVerify = async (flake_ref, attr_name) => {
    const dev_json = await nixEvalJson(
      flake_ref +
        '#nixosConfigurations.' +
        attr_name +
        '.config.boot.loader.grub.devices'
    )
    if (dev_json !== '["nodev"]') {
      throw new Error('Unsafe boot.loader.grub.devices=' + dev_json)
    }
  },
  fstabVerify = async (toplevel, volume_li) => {
    const fstab_path = join(toplevel, 'etc/fstab'),
      text = await readFile(fstab_path, 'utf8'),
      line_li = text
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'))
    for (const { mountpoint: mp, neededForBoot } of volume_li) {
      if (!neededForBoot) continue
      const entry = line_li.find((line) => line.split(/\s+/)[1] === mp)
      if (!entry || !entry.includes('x-initrd.mount')) {
        throw new Error('fstab missing x-initrd.mount for ' + mp)
      }
    }
  }

export const IMG_ZST = 0,
  IMG_SHA256 = 1,
  IMG_STATIC_ZSTD = 2,
  IMG_STATIC_BUSYBOX = 3,
  IMG_RAW_BYTES = 4,
  sysBuild = async (host_li) => {
    const ref_li = host_li.map(
      (item) =>
        flakeRef(DIR_NIX) +
        '#nixosConfigurations.' +
        item[HOST_NAME] +
        '.config.system.build.toplevel'
    )
    // Resolve by the actual hostname in each closure before switching any node.
    const outputs = await nixBuild(ref_li, true),
      by_name = new Map()
    for (const path of outputs) {
      const name = (await readFile(join(path, 'etc/hostname'), 'utf8')).trim()
      if (by_name.has(name)) throw new Error('Duplicate system for ' + name)
      by_name.set(name, path)
    }
    return host_li.map((host) => {
      const name = host[HOST_NAME],
        path = by_name.get(name)
      if (!path) throw new Error('Missing system for ' + name)
      return path
    })
  },
  bootImgBuild = async (host_name) => {
    // Protect raw images. nixos-install requires traversable mount parents.
    for (const dir of [IMG_DIR, MNT_BASE]) {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const info = await lstat(dir)
      if (!info.isDirectory() || info.uid !== 0) {
        throw new Error('Unsafe image directory ' + dir)
      }
      await chmod(dir, dir === IMG_DIR ? 0o700 : 0o755)
    }
    const flake_ref = flakeRef(DIR_NIX),
      attr_name = host_name + '-boot',
      host_layout = JSON.parse(
        await nixEvalJson(flake_ref + '#lib.hostLayout.' + host_name)
      ),
      { bios, esp, boot } = host_layout.boot_sizes,
      raw_lv_size = host_layout.raw_lv_size || '',
      raw_lv_cnt = host_layout.raw_lv_cnt,
      use_raw_lv = raw_lv_size !== '' && raw_lv_cnt > 0,
      volume_li = host_layout.volumes

    await grubDevicesVerify(flake_ref, attr_name)

    const toplevel = await nixBuildOne(
      flake_ref +
        '#nixosConfigurations.' +
        attr_name +
        '.config.system.build.toplevel'
    )
    await fstabVerify(toplevel, volume_li)

    const target_sys = await nixEvalRaw(
        flake_ref +
          '#nixosConfigurations.' +
          attr_name +
          '.pkgs.stdenv.hostPlatform.system'
      ),
      tools_pkg = await nixBuildOne(flake_ref + '#img-tools'),
      grub_pkg =
        target_sys === 'x86_64-linux'
          ? await nixBuildOne(flake_ref + '#grub2')
          : '',
      zstd_pkg = await nixBuildOne(
        flake_ref + '#packages.' + target_sys + '.static-zstd^bin'
      ),
      busybox_pkg = await nixBuildOne(
        flake_ref + '#packages.' + target_sys + '.static-busybox^out'
      ),
      zstd_bin = join(zstd_pkg, 'bin/zstd'),
      tools_bin = join(tools_pkg, 'bin'),
      clean_env = { ...env, PATH: tools_bin + ':' + (env.PATH || '') }
    delete clean_env.LD_LIBRARY_PATH

    const run = $({ env: clean_env }),
      bytes = await nixPathSize(toplevel),
      image_bytes = imageSizeBytes(
        [raw_lv_size, raw_lv_cnt, host_layout.root_lv_size, bios, esp, boot],
        bytes
      ),
      raw_path = join(IMG_DIR, attr_name + '-' + pid + '.raw'),
      zst_path = join(IMG_DIR, attr_name + '.raw.zst'),
      mnt = join(MNT_BASE, attr_name + '-' + pid),
      top_mnt = join(MNT_BASE, attr_name + '-top-' + pid),
      vg_tmp = 'anydb_build_' + pid

    console.log(
      'Boot image',
      attr_name,
      'closure bytes',
      bytes,
      'raw bytes',
      image_bytes
    )
    await rm(raw_path, { force: true })
    await rm(zst_path, { force: true })
    await mkdir(mnt)
    await mkdir(top_mnt)

    await run`truncate -s ${String(image_bytes)} ${raw_path}`
    const loop = (
        await run`losetup --find --show --partscan ${raw_path}`
      ).stdout.trim(),
      p2 = loop + 'p2',
      p3 = loop + 'p3',
      p4 = loop + 'p4',
      lvm_cfg =
        'devices { filter = [ "a|^' +
        p4 +
        '$|", "r|.*|" ] use_devicesfile = 0 }',
      btrfs_dev = use_raw_lv ? '/dev/' + vg_tmp + '/root' : p4

    let vg_created = false,
      verified = false
    try {
      await imageFormat(
        run,
        loop,
        bios,
        esp,
        boot,
        raw_lv_cnt,
        lvm_cfg,
        vg_tmp,
        () => {
          vg_created = true
        }
      )
      await run`mkfs.btrfs -f -L NIXOS ${btrfs_dev}`

      await run`mount ${btrfs_dev} ${top_mnt}`
      for (const { name: sub } of volume_li) {
        await run`btrfs subvolume create ${join(top_mnt, sub)}`
      }
      await run`umount ${top_mnt}`

      // Mount the root first. Set NoCOW on empty directories before installation.
      for (const { name, mountpoint, options, noCow } of volume_li) {
        const target = join(mnt, mountpoint),
          opts = ['subvol=' + name, ...options].join(',')
        await mkdir(target, { recursive: true })
        await run`mount -o ${opts} ${btrfs_dev} ${target}`
        if (noCow) await run`chattr +C ${target}`
      }
      const journal_dir = join(mnt, 'var/log/journal')
      await mkdir(journal_dir, { recursive: true })
      await run`chattr +C ${journal_dir}`

      await mkdir(join(mnt, 'boot'), { recursive: true })
      await run`mount ${p3} ${join(mnt, 'boot')}`
      await mkdir(join(mnt, 'boot/efi'), { recursive: true })
      await run`mount ${p2} ${join(mnt, 'boot/efi')}`

      const root_ssh = join(mnt, 'root/.ssh')
      await mkdir(root_ssh, { recursive: true, mode: 0o700 })
      await run`install -m 0600 ${SSH_KEY} ${join(root_ssh, 'id_ed25519')}`
      await run`install -m 0644 ${SSH_PUB} ${join(root_ssh, 'id_ed25519.pub')}`

      await run`nixos-install --root ${mnt} --system ${toplevel} --no-root-passwd --no-channel-copy`

      // Only the loop device gets BIOS GRUB. ARM64 uses removable EFI.
      if (target_sys === 'x86_64-linux') {
        await run`${join(grub_pkg, 'bin/grub-install')} --target=i386-pc --boot-directory=${join(mnt, 'boot')} --modules=${'part_gpt ext2 search_fs_uuid search_label normal'} --recheck ${loop}`
      }

      await bootImageVerify(run, mnt, target_sys, toplevel)
      const store_cnt = (await readdir(join(mnt, 'nix/store'))).length
      if (store_cnt < 10) {
        throw new Error('Image /nix/store looks empty: count=' + store_cnt)
      }

      verified = true
    } finally {
      await imageRelease(run, [mnt, top_mnt], loop, raw_path, async () => {
        if (!vg_created) return
        await run`vgchange --config ${lvm_cfg} -an ${vg_tmp}`
        if (!verified) return
        const tmp_dev = join(IMG_DIR, 'lvm-dev-' + pid),
          rename_cfg =
            'devices { dir = "' +
            tmp_dev +
            '" filter = [ "a|^' +
            p4 +
            '$|", "r|.*|" ] use_devicesfile = 0 }'
        await mkdir(tmp_dev, { recursive: true, mode: 0o700 })
        try {
          await run`vgrename --config ${rename_cfg} ${vg_tmp} vg0`
        } finally {
          await rm(tmp_dev, { recursive: true, force: true }).catch(() => {})
        }
      })
    }

    await run`zstd -T0 -3 -f --rm ${raw_path} -o ${zst_path}`
    const zst_size = (await stat(zst_path)).size
    if (zst_size < 150 * 1048576) {
      throw new Error('Compressed boot image unexpectedly small: ' + zst_size)
    }
    const sha256 = await sha256File(zst_path)
    return [
      zst_path,
      sha256,
      zstd_bin,
      join(busybox_pkg, 'bin/busybox'),
      image_bytes
    ]
  }
