import { HOST_IPV4, HOST_NAME, HOST_PORT } from 'lib/host/flat.js'
import { VPS_DISK_LAYOUT, vpsConfMapLoad, vpsConfResolve } from '../gen.js'
import {
  diskPlan,
  LAYOUT_BIOS,
  LAYOUT_ESP,
  LAYOUT_BOOT,
  LAYOUT_RAW_CNT,
  PLAN_RAW_BYTES,
  PLAN_FREE_COUNT,
  PLAN_ROOT_BYTES,
  PLAN_MIN_DISK
} from './plan.js'
import { diskProbe } from './probe.js'

const gib = (bytes) => bytes / 2 ** 30 + ' GiB'

export const hostDiskLayout = async (name) => {
    const conf = (await vpsConfMapLoad()).get(name) ?? vpsConfResolve()
    return conf[VPS_DISK_LAYOUT]
  },
  diskPreview = async (item, layout, image_bytes, jump = '') => {
    const name = item[HOST_NAME],
      [dev, bytes, sector] = await diskProbe(
        name,
        item[HOST_IPV4],
        item[HOST_PORT],
        jump
      ),
      plan = diskPlan(bytes, sector, image_bytes, layout)
    console.log(
      'Disk plan',
      name,
      dev,
      gib(bytes),
      'sector',
      sector,
      'image',
      gib(image_bytes)
    )
    console.log(
      'Boot',
      layout[LAYOUT_BIOS],
      layout[LAYOUT_ESP],
      layout[LAYOUT_BOOT],
      'AnyDB',
      layout[LAYOUT_RAW_CNT],
      'x',
      gib(plan[PLAN_RAW_BYTES]),
      'total',
      gib(plan[PLAN_RAW_BYTES] * layout[LAYOUT_RAW_CNT]),
      'root',
      gib(plan[PLAN_ROOT_BYTES]),
      'free PE',
      plan[PLAN_FREE_COUNT],
      'minimum bytes',
      plan[PLAN_MIN_DISK]
    )
    return bytes
  }
