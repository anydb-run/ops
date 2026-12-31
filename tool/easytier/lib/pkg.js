import read from '@1-/read'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import {
  ET_OS_LINUX_ARM64,
  ET_OS_LINUX_X64,
  ET_OS_MAC_ARM64,
  ET_OS_WIN_ARM64,
  ET_OS_WIN_X64
} from 'lib/net/easytier.js'
import $ from 'lib/zx.js'

const VER_PATH = join(import.meta.dirname, '../../../nix/ver.json'),
  VER = JSON.parse(await read(VER_PATH)),
  REL_BASE =
    'https://github.com/EasyTier/EasyTier/releases/download/v' +
    VER.soft.easytier +
    '/',
  ASSET_MAP = new Map([
    [ET_OS_MAC_ARM64, 'macos-aarch64'],
    [ET_OS_LINUX_X64, 'linux-x86_64'],
    [ET_OS_LINUX_ARM64, 'linux-aarch64'],
    [ET_OS_WIN_X64, 'windows-x86_64'],
    [ET_OS_WIN_ARM64, 'windows-arm64']
  ])

export const ET_VER = VER.soft.easytier,
  TMP_DIR = '/tmp/easytier-setup',
  etAssetByOs = (os_kind) => {
    const slug = ASSET_MAP.get(os_kind)
    if (!slug) throw new Error('Unsupported EasyTier OS kind: ' + os_kind)
    return 'easytier-' + slug + '-v' + ET_VER + '.zip'
  },
  etZipFetch = async (os_kind) => {
    const asset_name = etAssetByOs(os_kind),
      zip_path = join(TMP_DIR, asset_name)
    await mkdir(TMP_DIR, { recursive: true })
    if (!existsSync(zip_path)) {
      console.log('==> Downloading ' + asset_name + '...')
      await $`curl -fSL --retry 3 -o ${zip_path} ${REL_BASE + asset_name}`
    }
    return zip_path
  }
