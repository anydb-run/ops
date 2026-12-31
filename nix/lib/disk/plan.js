import {
  DISK_BIOS_MIB,
  DISK_BOOT_MIB,
  DISK_ESP_MIB,
  DISK_MIN_ROOT,
  DISK_RAW_CNT,
  DISK_RAW_SIZE,
  DISK_ROOT_SIZE
} from 'lib/nix/DISK.js'

export const LAYOUT_RAW_SIZE = 0,
  LAYOUT_RAW_CNT = 1,
  LAYOUT_ROOT_SIZE = 2,
  LAYOUT_BIOS = 3,
  LAYOUT_ESP = 4,
  LAYOUT_BOOT = 5,
  LAYOUT_MIN_ROOT = 6,
  PLAN_MIN_DISK = 0,
  PLAN_ROOT_BYTES = 1,
  PLAN_RAW_BYTES = 2,
  PLAN_FREE_COUNT = 3

const MIB = 2 ** 20,
  GIB = 1024 * MIB,
  SECTOR = 512,
  GPT_START = 2048 * SECTOR,
  GPT_TAIL = 33 * SECTOR,
  GROW_THRESHOLD = 2081 * SECTOR,
  PE_START = MIB,
  PE = 16 * MIB,
  positive = (value, label) => {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error('Invalid ' + label)
    }
    return value
  },
  aligned = (value, label) => {
    if (positive(value, label) % SECTOR) {
      throw new Error('Unaligned ' + label)
    }
  },
  peRound = (bytes) => Math.ceil(bytes / PE) * PE,
  peCount = (part) => Math.floor((part - PE_START) / PE),
  partStart = (bios, esp, boot) =>
    GPT_START + [bios, esp, boot].map(diskSizeBytes).reduce((a, b) => a + b),
  minDisk = (image, start, need) => {
    const required = positive(start + need + GPT_TAIL, 'required disk capacity')
    if (required <= image) return image
    // grow.sh leaves partition 4 untouched through a 2081-sector tail.
    return positive(
      Math.max(required, image - GPT_TAIL + GROW_THRESHOLD + SECTOR),
      'minimum disk size'
    )
  }

export const diskSizeBytes = (spec) => {
    if (spec === '') return 0
    if (typeof spec !== 'string' || !/^[1-9]\d*[GM]$/.test(spec)) {
      throw new Error('Invalid disk size')
    }
    const unit = spec.endsWith('G') ? 1024 * MIB : MIB
    return positive(Number(spec.slice(0, -1)) * unit, 'disk size')
  },
  diskLayout = (option_li = []) => {
    if (
      !Array.isArray(option_li) ||
      option_li.some((pair) => !Array.isArray(pair) || pair.length !== 2)
    )
      throw new Error('Invalid disk options')
    const map = new Map(option_li)
    if (map.size !== option_li.length) throw new Error('Duplicate disk option')
    const option = (key, fallback) => {
        const value = map.get(key)
        map.delete(key)
        return value === undefined ? fallback : value
      },
      spec = (key) => {
        const val = option(key, '')
        diskSizeBytes(val)
        return val
      },
      raw = spec(DISK_RAW_SIZE),
      cnt = option(DISK_RAW_CNT, raw ? 1 : 0),
      root = spec(DISK_ROOT_SIZE),
      min_root = spec(DISK_MIN_ROOT),
      partition = (key, label, smallest, standard) => {
        const mib = option(key, standard)
        if (!Number.isSafeInteger(mib) || mib < smallest) {
          throw new Error(label + ' requires at least ' + smallest + ' MiB')
        }
        positive(mib * MIB, label + ' size')
        return mib === 1024 ? '1G' : mib + 'M'
      },
      bios = partition(DISK_BIOS_MIB, 'BIOS', 1, 1),
      esp = partition(DISK_ESP_MIB, 'ESP', 128, 256),
      boot = partition(DISK_BOOT_MIB, 'boot', 512, 1024)
    if (map.size) throw new Error('Unknown disk option')
    if (!Number.isInteger(cnt) || (raw ? cnt < 1 || cnt > 16 : cnt !== 0)) {
      throw new Error('Invalid raw LV count')
    }
    if (root && !raw) throw new Error('Root LV size requires LVM')
    if (
      root &&
      peRound(diskSizeBytes(root)) < peRound(diskSizeBytes(min_root))
    ) {
      throw new Error('Root LV smaller than minimum root')
    }
    return [raw, cnt, root, bios, esp, boot, min_root]
  },
  imageSizeBytes = (layout, closure_bytes) => {
    const [, cnt, , bios, esp, boot] = layout,
      // Keep the standard image budget, but protect root on larger layouts.
      // Initial raw LVs occupy one extent each until the target grows them.
      payload = Math.ceil(
        (positive(closure_bytes, 'closure size') * 1.6) / GIB
      ),
      lvm = cnt ? PE_START + cnt * PE : 0,
      metadata = partStart(bios, esp, boot) + GPT_TAIL + lvm,
      // Leave at least 512 MiB beyond the inflated closure for installation.
      overhead = Math.max(cnt ? 3 : 2, Math.ceil((metadata + 512 * MIB) / GIB))
    return positive((payload + overhead) * GIB, 'image size')
  },
  diskPlan = (disk_bytes, sector_bytes, image_bytes, layout) => {
    if (sector_bytes !== SECTOR)
      throw new Error('Image requires 512-byte sectors')
    aligned(disk_bytes, 'disk size')
    aligned(image_bytes, 'image size')
    const [raw, cnt, root, bios, esp, boot, min_root] = layout,
      start = partStart(bios, esp, boot),
      image_part = positive(
        image_bytes - start - GPT_TAIL,
        'image partition 4'
      ),
      part =
        disk_bytes - image_bytes + GPT_TAIL > GROW_THRESHOLD
          ? disk_bytes - start - GPT_TAIL
          : image_part,
      min_bytes = diskSizeBytes(min_root)
    if (disk_bytes < image_bytes) throw new Error('Disk smaller than image')
    if (!cnt) {
      const min_disk = minDisk(image_bytes, start, min_bytes)
      if (disk_bytes < min_disk) throw new Error('Insufficient root capacity')
      return [min_disk, part, 0, 0]
    }
    // build.js initially gives each raw LV one PE. The initial root cannot shrink.
    const initial =
        positive(peCount(image_part) - cnt, 'image root extents') * PE,
      floor = Math.max(initial, peRound(min_bytes)),
      cap = peRound(diskSizeBytes(root)),
      raw_bytes = peRound(diskSizeBytes(raw)),
      raw_total = raw_bytes * cnt,
      min_disk = minDisk(
        image_bytes,
        start,
        PE_START + raw_total + (cap || floor)
      )
    if (cap && cap < floor) throw new Error('Root LV smaller than image root')
    if (disk_bytes < min_disk) throw new Error('Insufficient disk capacity')
    const remaining = peCount(part) * PE - raw_total,
      root_bytes = cap || remaining,
      free_count = (remaining - root_bytes) / PE
    return [min_disk, root_bytes, raw_bytes, free_count]
  }
