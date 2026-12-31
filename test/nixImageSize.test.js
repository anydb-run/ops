import { expect, test } from 'bun:test'
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import write from '@3-/write'
import {
  DISK_BIOS_MIB,
  DISK_BOOT_MIB,
  DISK_ESP_MIB,
  DISK_RAW_CNT,
  DISK_RAW_SIZE
} from 'lib/nix/DISK.js'
import {
  PLAN_ROOT_BYTES,
  diskLayout,
  diskPlan,
  imageSizeBytes
} from '../nix/lib/disk/plan.js'

const MIB = 2 ** 20,
  GIB = 2 ** 30,
  DUAL = [
    [DISK_RAW_SIZE, '25G'],
    [DISK_RAW_CNT, 2]
  ],
  size = (options, closure = GIB) =>
    imageSizeBytes(diskLayout(options), closure)

test('preserves standard and compact image sizes across closure boundaries', () => {
  for (const options of [
    [],
    [
      [DISK_ESP_MIB, 128],
      [DISK_BOOT_MIB, 512]
    ]
  ]) {
    for (const [closure, gib] of [
      [1, 3],
      [640 * MIB, 3],
      [640 * MIB + 1, 4],
      [GIB, 4],
      [3 * GIB, 7]
    ]) {
      expect(size(options, closure)).toBe(gib * GIB)
      expect(size([...options, ...DUAL], closure)).toBe((gib + 1) * GIB)
    }
  }
})

test('leaves room for the closure even when boot exceeds the old image', () => {
  const custom = [
      [DISK_BIOS_MIB, 4],
      [DISK_ESP_MIB, 1024],
      [DISK_BOOT_MIB, 6144]
    ],
    image = size(custom)
  expect(image).toBe(10 * GIB)
  expect(diskPlan(image, 512, image, diskLayout(custom))[PLAN_ROOT_BYTES]).toBe(
    image - (1 + 4 + 1024 + 6144) * MIB - 33 * 512
  )
  expect(() => diskPlan(image - 512, 512, image, diskLayout(custom))).toThrow(
    'smaller than image'
  )
})

test('accounts for the PV and one initial extent per raw volume', () => {
  const option = (cnt) => [
      [DISK_RAW_SIZE, '16M'],
      [DISK_RAW_CNT, cnt],
      [DISK_ESP_MIB, 128],
      [DISK_BOOT_MIB, 2200]
    ],
    many = option(16),
    image = size(many)
  expect(size(option(1))).toBe(5 * GIB)
  expect(image).toBe(6 * GIB)
  expect(
    diskPlan(image, 512, image, diskLayout(many))[PLAN_ROOT_BYTES]
  ).toBeGreaterThanOrEqual(2 * GIB + 512 * MIB)
  expect(size([[DISK_BOOT_MIB, 2200], [DISK_ESP_MIB, 128], ...DUAL])).toBe(
    size(option(2))
  )
})

test('rejects invalid closure measurements and unsafe image arithmetic', () => {
  for (const bytes of [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
    expect(() => size([], bytes)).toThrow()
  }
  expect(() => size([[DISK_BOOT_MIB, 2 ** 33 - 1]])).toThrow()
})

test('estimates the selected layout once and rechecks actual bytes before reset', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nix-image-size-')),
    put = (file, body) => write(join(dir, file), body),
    item = ['fixture', '192.0.2.1']
  try {
    for (const file of [
      'nix/setup/lib/preflight.js',
      'nix/lib/disk/preview.js',
      'nix/lib/disk/plan.js',
      'lib/nix/DISK.js',
      'lib/host/flat.js'
    ]) {
      const dest = join(
        dir,
        file.startsWith('lib/') ? 'node_modules' : '',
        file
      )
      await mkdir(dirname(dest), { recursive: true })
      await copyFile(join(import.meta.dirname, '..', file), dest)
    }
    put('nix/setup/lib/target.js', 'export const targetCheck = () => {}')
    put(
      'nix/setup/lib/contabo.js',
      'export const contaboDebianCheck = () => "running"'
    )
    put('nix/lib/sync.js', 'export const anydbPlan = () => {}')
    put(
      'nix/lib/gen.js',
      `
      import { DISK_BOOT_MIB } from 'lib/nix/DISK.js'
      import { diskLayout } from './disk/plan.js'
      export let loads = 0
      export const VPS_DISK_LAYOUT = 0,
        vpsConfResolve = () => { throw Error("missing layout") },
        vpsConfMapLoad = () => {
          ++loads
          return new Map([["fixture", [diskLayout([[DISK_BOOT_MIB, 6144]])]]])
        }
      `
    )
    put(
      'nix/lib/build.js',
      `
      export let builds = 0
      export const IMG_RAW_BYTES = 0, IMG_SHA256 = 1,
        bootImgBuild = () => { ++builds; return [10 * 2 ** 30, 'fixture'] },
        sysBuild = () => ['fixture']
      `
    )
    put(
      'nix/lib/disk/probe.js',
      'export const diskProbe = () => ["fixture", 9 * 2 ** 30, 512]'
    )
    const { resetPreflight } = await import(
        join(dir, 'nix/setup/lib/preflight.js')
      ),
      build = await import(join(dir, 'nix/lib/build.js')),
      gen = await import(join(dir, 'nix/lib/gen.js'))
    await resetPreflight(item, '', true)
    expect(gen.loads).toBe(1)
    expect(build.builds).toBe(0)
    await expect(resetPreflight(item)).rejects.toThrow('smaller than image')
    expect(build.builds).toBe(1)
    expect(gen.loads).toBe(2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
