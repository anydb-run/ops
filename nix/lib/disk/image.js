// Only the temporary loop image may be partitioned on the builder.
export const imageFormat = async (
  run,
  loop,
  bios,
  esp,
  boot,
  raw_lv_cnt,
  lvm_cfg,
  vg_tmp,
  created
) => {
  if (!/^\/dev\/loop[0-9]+$/.test(loop)) throw new Error('Invalid image loop')
  const p2 = loop + 'p2',
    p3 = loop + 'p3',
    p4 = loop + 'p4',
    sector = (await run`blockdev --getss ${loop}`).stdout.trim()
  if (sector !== '512') throw new Error('Expected 512-byte image sectors')
  await run`sgdisk -Z ${loop}`
  await run`sgdisk -n ${'1:2048:+' + bios} -t 1:EF02 -c 1:BIOS ${loop}`
  await run`sgdisk -n ${'2:0:+' + esp} -t 2:EF00 -c 2:ESP ${loop}`
  await run`sgdisk -n ${'3:0:+' + boot} -t 3:8300 -c 3:BOOT ${loop}`
  if (raw_lv_cnt) {
    await run`sgdisk -n 4:0:0 -t 4:8E00 -c 4:ANYDB_PV ${loop}`
  } else {
    await run`sgdisk -n 4:0:0 -t 4:8300 -c 4:NIXOS ${loop}`
  }
  await run`partprobe ${loop}`.nothrow()

  if (raw_lv_cnt) {
    // Use a temporary VG name and strict single-device filter so a builder
    // already running vg0 can safely build images for other hosts.
    await run`pvcreate --config ${lvm_cfg} -ff -y ${p4}`
    await run`vgcreate --config ${lvm_cfg} -s 16M ${vg_tmp} ${p4}`
    created()
    // Create root before anydb_raw so the raw LV sits at the tail and grows as a single contiguous segment.
    const vg_pe = Number(
      (
        await run`vgs --config ${lvm_cfg} --noheadings -o vg_extent_count ${vg_tmp}`
      ).stdout.trim()
    )
    if (!Number.isInteger(vg_pe) || vg_pe < raw_lv_cnt + 1) {
      throw new Error('Unexpected LVM extent count ' + vg_pe)
    }
    await run`lvcreate --config ${lvm_cfg} -l ${String(vg_pe - raw_lv_cnt)} -n root ${vg_tmp}`
    for (let idx = 0; idx < raw_lv_cnt; ++idx) {
      const lv_name = 'anydb_raw' + (raw_lv_cnt === 1 ? '' : idx)
      await run`lvcreate --config ${lvm_cfg} -l 1 -r 0 -n ${lv_name} ${vg_tmp}`
      await run`dd if=/dev/zero of=${'/dev/' + vg_tmp + '/' + lv_name} bs=4096 count=64 conv=fsync`
    }
  }

  await run`mkfs.vfat -F 32 -n ESP ${p2}`
  await run`mkfs.ext4 -F -L BOOT ${p3}`
}
