import read from '@1-/read'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { isIPv4, isIPv6 } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { env } from 'node:process'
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
  SRI_SHA256_RE = /^sha256-[A-Za-z0-9+/]{43}=$/,
  CIDR_PREFIX_RE = /^(?:0|[1-9]\d*)$/,
  IPV6_CHAR_RE = /^[0-9a-fA-F:.]+$/,
  TARGET_MAP = new Map([
    [ET_OS_MAC_ARM64, ['macos-aarch64', 'aarch64-darwin']],
    [ET_OS_LINUX_X64, ['linux-x86_64', 'x86_64-linux']],
    [ET_OS_LINUX_ARM64, ['linux-aarch64', 'aarch64-linux']],
    [ET_OS_WIN_X64, ['windows-x86_64', 'x86_64-windows']],
    [ET_OS_WIN_ARM64, ['windows-arm64', 'aarch64-windows']]
  ]),
  osTarget = (os_kind) => {
    const target = TARGET_MAP.get(os_kind)
    if (!target) throw new Error('Unsupported EasyTier OS kind: ' + os_kind)
    return target
  },
  etHashByOs = (os_kind) => {
    const [, sys] = osTarget(os_kind),
      hash = VER.softHash?.easytier?.[sys]
    if (typeof hash !== 'string' || !SRI_SHA256_RE.test(hash)) {
      throw new Error('Missing or invalid EasyTier softHash for ' + sys)
    }
    return hash
  },
  etCacheDir = () =>
    join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'ops', 'easytier'),
  fileSriSha256 = async (file_path) => {
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(file_path)) {
      hash.update(chunk)
    }
    return 'sha256-' + hash.digest('base64')
  }

export const ET_VER = VER.soft.easytier,
  meshCidrCheck = (mesh_cidr) => {
    if (typeof mesh_cidr !== 'string') {
      throw new Error('Invalid EasyTier mesh_cidr: ' + String(mesh_cidr))
    }
    const part_li = mesh_cidr.split('/')
    if (part_li.length !== 2) {
      throw new Error('Invalid EasyTier mesh_cidr: ' + mesh_cidr)
    }
    const [addr, prefix_str] = part_li
    if (!CIDR_PREFIX_RE.test(prefix_str)) {
      throw new Error('Invalid EasyTier mesh_cidr: ' + mesh_cidr)
    }
    const prefix = Number(prefix_str)
    if (isIPv4(addr) && prefix <= 32) return mesh_cidr
    if (IPV6_CHAR_RE.test(addr) && isIPv6(addr) && prefix <= 128) {
      return mesh_cidr
    }
    throw new Error('Invalid EasyTier mesh_cidr: ' + mesh_cidr)
  },
  etAssetByOs = (os_kind) => {
    const [slug] = osTarget(os_kind)
    return 'easytier-' + slug + '-v' + ET_VER + '.zip'
  },
  etZipFetch = async (os_kind) => {
    const asset_name = etAssetByOs(os_kind),
      expected_hash = etHashByOs(os_kind),
      cache_dir = etCacheDir(),
      zip_path = join(cache_dir, asset_name)

    await mkdir(cache_dir, { recursive: true, mode: 0o700 })

    let cached_stat = null
    try {
      cached_stat = await lstat(zip_path)
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err
    }

    if (cached_stat) {
      if (!cached_stat.isFile()) {
        throw new Error('Invalid EasyTier cache entry: ' + zip_path)
      }
      const actual_hash = await fileSriSha256(zip_path)
      if (actual_hash !== expected_hash) {
        await rm(zip_path, { force: true })
        throw new Error(
          'EasyTier cached archive SHA-256 mismatch for ' +
            asset_name +
            ': expected ' +
            expected_hash +
            ', got ' +
            actual_hash
        )
      }
      return zip_path
    }

    // Download and verify inside a private staging directory before atomic rename.
    const stage_dir = await mkdtemp(join(cache_dir, '.stage-'))
    try {
      const tmp_zip = join(stage_dir, asset_name)
      console.log('==> Downloading ' + asset_name + '...')
      await $`curl -fSL --retry 3 -o ${tmp_zip} ${REL_BASE + asset_name}`
      const actual_hash = await fileSriSha256(tmp_zip)
      if (actual_hash !== expected_hash) {
        throw new Error(
          'EasyTier archive SHA-256 mismatch for ' +
            asset_name +
            ': expected ' +
            expected_hash +
            ', got ' +
            actual_hash
        )
      }
      await chmod(tmp_zip, 0o600)
      await rename(tmp_zip, zip_path)
    } finally {
      await rm(stage_dir, { recursive: true, force: true })
    }
    return zip_path
  }
