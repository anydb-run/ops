import { describe, expect, test } from 'bun:test'
import {
  DISK_BIOS_MIB,
  DISK_BOOT_MIB,
  DISK_ESP_MIB,
  DISK_MIN_ROOT,
  DISK_RAW_CNT,
  DISK_RAW_SIZE,
  DISK_ROOT_SIZE
} from 'lib/nix/DISK.js'
import {
  PLAN_MIN_DISK,
  PLAN_ROOT_BYTES,
  diskLayout,
  diskPlan,
  diskSizeBytes
} from '../nix/lib/disk/plan.js'

const MIB = 2 ** 20,
  GIB = 2 ** 30,
  IMAGE = 5 * GIB,
  TAIL = 33 * 512,
  DUAL = [
    [DISK_BIOS_MIB, 1],
    [DISK_ESP_MIB, 128],
    [DISK_BOOT_MIB, 512],
    [DISK_RAW_CNT, 2],
    [DISK_RAW_SIZE, '25G']
  ],
  plan = (size, option_li = DUAL) =>
    diskPlan(size, 512, IMAGE, diskLayout(option_li))

describe('disk layout', () => {
  test('uses standard boot sizes and optional raw count', () => {
    const basic = ['', 0, '', '1M', '256M', '1G', '']
    expect(diskLayout()).toEqual(basic)
    expect(diskLayout([[DISK_RAW_CNT, 0]])).toEqual(basic)
    expect(diskLayout([[DISK_RAW_SIZE, '9G']])).toEqual([
      '9G',
      1,
      '',
      '1M',
      '256M',
      '1G',
      ''
    ])
    expect(diskLayout(DUAL)).toEqual(['25G', 2, '', '1M', '128M', '512M', ''])
    expect(diskSizeBytes('')).toBe(0)
    expect(diskSizeBytes('1G')).toBe(diskSizeBytes('1024M'))
  })

  test('keeps exact custom MiB sizes regardless of option order', () => {
    const custom = [
      [DISK_BOOT_MIB, 678],
      [DISK_ESP_MIB, 135],
      [DISK_BIOS_MIB, 3]
    ]
    expect(diskLayout(custom)).toEqual(['', 0, '', '3M', '135M', '678M', ''])
    expect(plan(IMAGE, custom)[PLAN_ROOT_BYTES]).toBe(IMAGE - 817 * MIB - TAIL)
    expect(diskLayout(custom.toReversed())).toEqual(diskLayout(custom))
  })

  test('enforces the supported ESP and boot size boundaries', () => {
    const smallest = [
      [DISK_ESP_MIB, 128],
      [DISK_BOOT_MIB, 512]
    ]
    expect(diskLayout(smallest)).toEqual(['', 0, '', '1M', '128M', '512M', ''])
    expect(diskLayout([[DISK_ESP_MIB, 129]])).toEqual([
      '',
      0,
      '',
      '1M',
      '129M',
      '1G',
      ''
    ])
    expect(diskLayout([[DISK_BOOT_MIB, 513]])).toEqual([
      '',
      0,
      '',
      '1M',
      '256M',
      '513M',
      ''
    ])
    expect(() => diskLayout([[DISK_ESP_MIB, 127]])).toThrow('ESP')
    expect(() => diskLayout([[DISK_BOOT_MIB, 511]])).toThrow('boot')
    expect(() => plan(80 * GIB, [[DISK_ESP_MIB, 64]])).toThrow('ESP')
    expect(() => plan(80 * GIB, [[DISK_BOOT_MIB, 128]])).toThrow('boot')
  })

  test('rejects duplicate partition dimensions in either option order', () => {
    for (const [key, mib] of DUAL.slice(0, 3)) {
      const custom = [key, mib + 1]
      expect(() => diskLayout([...DUAL, [key, mib]])).toThrow('Duplicate')
      expect(() => diskLayout([...DUAL, custom])).toThrow('Duplicate')
      expect(() => diskLayout([custom, ...DUAL])).toThrow('Duplicate')
      expect(() => plan(80 * GIB, [...DUAL, custom])).toThrow('Duplicate')
    }
  })

  test('rejects impossible layouts and malformed options', () => {
    for (const value of [
      null,
      2,
      '-1G',
      '0M',
      '3g',
      '1.1G',
      '8T',
      '999999999G'
    ]) {
      expect(() => diskSizeBytes(value)).toThrow()
    }
    for (const option_li of [
      [[4, true]], // Removed compact-layout switch.
      [[DISK_RAW_CNT, 1]],
      [[DISK_RAW_CNT, -1]],
      [
        [DISK_RAW_CNT, 0],
        [DISK_RAW_SIZE, '25G']
      ],
      [
        [DISK_RAW_CNT, 17],
        [DISK_RAW_SIZE, '25G']
      ],
      [
        [DISK_RAW_CNT, 1.5],
        [DISK_RAW_SIZE, '25G']
      ],
      [[DISK_ROOT_SIZE, '8G']],
      [[DISK_BIOS_MIB, -1]],
      [[DISK_ESP_MIB, 0]],
      [[DISK_BOOT_MIB, 512.5]],
      [[DISK_BOOT_MIB, '512M']],
      [[DISK_BOOT_MIB]],
      [
        [DISK_BOOT_MIB, 10],
        [DISK_BOOT_MIB, 11]
      ],
      [[99, '8G']],
      [...DUAL, [DISK_ROOT_SIZE, '7G'], [DISK_MIN_ROOT, '8G']]
    ]) {
      expect(() => diskLayout(option_li)).toThrow()
    }
  })
})

describe('disk plan', () => {
  test('reserves two 25G LVs and gives all remaining extents to root', () => {
    // Partition 4 starts at 642 MiB. The PV header consumes one further MiB.
    // The image holds 279 extents, of which two already belong to the raw LVs.
    const min_disk = (643 + 2 * 25 * 1024 + 277 * 16) * MIB + TAIL
    for (const gib of [55, 80, 100, 128, 2048]) {
      expect(plan(gib * GIB)).toEqual([
        min_disk,
        (gib - 50) * GIB - 656 * MIB,
        25 * GIB,
        0
      ])
    }
    expect(plan(min_disk)[PLAN_ROOT_BYTES]).toBe(277 * 16 * MIB)
    expect(() => plan(min_disk - 512)).toThrow()
    expect(plan(min_disk + 512)).toEqual(plan(min_disk))
    expect(plan(min_disk + 16 * MIB)[PLAN_ROOT_BYTES]).toBe(278 * 16 * MIB)
  })

  test('rounds sizes up per LV and honors explicit root and minimum sizes', () => {
    const capped = [...DUAL, [DISK_ROOT_SIZE, '8193M']],
      min_disk = (643 + 50 * 1024 + 8208) * MIB + TAIL
    expect(plan(min_disk, capped)).toEqual([min_disk, 8208 * MIB, 25 * GIB, 0])
    expect(() => plan(min_disk - 512, capped)).toThrow()
    expect(plan(min_disk + 48 * MIB, capped)).toEqual([
      min_disk,
      8208 * MIB,
      25 * GIB,
      3
    ])
    const floor = [...DUAL, [DISK_MIN_ROOT, '8193M']]
    expect(plan(80 * GIB, floor)[PLAN_MIN_DISK]).toBe(min_disk)
    expect(plan(80 * GIB, floor)[PLAN_ROOT_BYTES]).toBe(30 * GIB - 656 * MIB)
    expect(() => plan(min_disk - 512, floor)).toThrow()
    expect(() => plan(80 * GIB, [...DUAL, [DISK_ROOT_SIZE, '4G']])).toThrow()
  })

  test('supports one and sixteen volumes without double counting image extents', () => {
    expect(plan(IMAGE, [[DISK_RAW_SIZE, '1M']])).toEqual([
      IMAGE,
      3808 * MIB,
      16 * MIB,
      0
    ])
    const many = [
      [DISK_RAW_SIZE, '17M'],
      [DISK_RAW_CNT, 16]
    ]
    expect(diskLayout(many)).toEqual(['17M', 16, '', '1M', '256M', '1G', ''])
    expect(plan(8 * GIB, many)).toEqual([
      (1283 + 3824 + 256) * MIB + TAIL,
      6384 * MIB,
      32 * MIB,
      0
    ])
  })

  test('honors the exact growpart threshold on a plain root', () => {
    const initial = IMAGE - 1282 * MIB - TAIL,
      first_growth = IMAGE + MIB + 512,
      floor = [[DISK_MIN_ROOT, '3838M']]
    expect(plan(IMAGE, [])).toEqual([IMAGE, initial, 0, 0])
    expect(plan(IMAGE + MIB, [])[PLAN_ROOT_BYTES]).toBe(initial)
    expect(() => plan(first_growth - 512, floor)).toThrow()
    expect(plan(first_growth, floor)[PLAN_MIN_DISK]).toBe(first_growth)
    expect(plan(first_growth, floor)[PLAN_ROOT_BYTES]).toBe(initial + MIB + 512)
  })

  test('rejects 4Kn targets, undersized or unaligned images and unsafe arithmetic', () => {
    for (const [disk, sector, image] of [
      [80 * GIB, 4096, IMAGE],
      [IMAGE - 512, 512, IMAGE],
      [80 * GIB, 512, 642 * MIB],
      [80 * GIB, 512, 675 * MIB],
      [80 * GIB, 512, IMAGE + 1],
      [80 * GIB + 1, 512, IMAGE],
      [2 ** 54, 512, IMAGE]
    ]) {
      expect(() => diskPlan(disk, sector, image, diskLayout(DUAL))).toThrow()
    }
    expect(() =>
      plan(80 * GIB, [
        [DISK_RAW_CNT, 16],
        [DISK_RAW_SIZE, '1000000G']
      ])
    ).toThrow()
  })
})
