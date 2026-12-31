import { anydbPlan } from '../../lib/sync.js'
import { HOST_NAME, HOST_IPV4 } from 'lib/host/flat.js'
import {
  bootImgBuild,
  IMG_RAW_BYTES,
  IMG_SHA256,
  sysBuild
} from '../../lib/build.js'
import { imageSizeBytes } from '../../lib/disk/plan.js'
import { diskPreview, hostDiskLayout } from '../../lib/disk/preview.js'
import { contaboDebianCheck } from './contabo.js'
import { targetCheck } from './target.js'

export const PRE_IMAGE = 0,
  PRE_DISK_BYTES = 1,
  PRE_SYSTEM = 2,
  resetPreflight = async (item, jump = '', preview = false) => {
    const name = item[HOST_NAME]
    targetCheck([item])
    await anydbPlan([name])
    const status = await contaboDebianCheck(name, item[HOST_IPV4])
    if (status !== 'running') throw new Error(name + ' is not running')
    const layout = await hostDiskLayout(name)
    if (preview) {
      const image_bytes = imageSizeBytes(layout, 2 ** 30)
      console.log(
        'Read-only estimate assuming a 1 GiB boot closure. Reset rechecks the built image.'
      )
      await diskPreview(item, layout, image_bytes, jump)
      console.log(
        'Steps: build both layers, check disk, reset to Debian, check disk again, install NixOS, verify'
      )
      return
    }
    const img = await bootImgBuild(name),
      [system] = await sysBuild([item]),
      bytes = await diskPreview(item, layout, img[IMG_RAW_BYTES], jump)
    console.log('Preflight passed', name, img[IMG_SHA256], system)
    return [img, bytes, system]
  }
