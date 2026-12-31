import { sleep } from 'bun'
import { identityCheck } from './target.js'
import { DISK_BYTES, DISK_NAME, SECTOR_BYTES } from '../../lib/disk/probe.js'
import { rootReport } from './rootVerify.js'
import { BOOT_ID, bootGuard, waitCheck } from './bootId.js'

const BASE = [
    'sector_bytes',
    'partition',
    'p1_bytes',
    'p2_bytes',
    'p3_bytes',
    'part_bytes',
    'tail_sectors',
    'root_device_bytes',
    'btrfs_bytes',
    'fs_block_bytes'
  ],
  LVM = [
    'pv_count',
    'pv_bytes',
    'pe_start',
    'pe_bytes',
    'pe_count',
    'vg_free_count',
    'lv_root'
  ],
  snapshot = (name, report) => {
    const map = rootReport(report),
      id = map.get('boot_id'),
      layout = new Map(),
      lvm = LVM.some((key) => map.has(key))
    if (map.get('host') !== name || !BOOT_ID.test(id)) {
      throw new Error('Invalid verification identity')
    }
    for (const key of [...BASE, ...(lvm ? LVM : [])]) {
      if (!/^\d+$/.test(map.get(key)))
        throw new Error('Invalid disk field ' + key)
      layout.set(key, map.get(key))
    }
    for (const [key, val] of map) {
      if (/^(lv_.*|raw\d*_bytes)$/.test(key)) layout.set(key, val)
    }
    // The kernel can assign a different dm number to the same verified root LV.
    if (!map.get('root_source') || !map.get('arch'))
      throw new Error('Missing system identity')
    if (!lvm) layout.set('root_source', map.get('root_source'))
    layout.set('arch', map.get('arch'))
    return [id, layout, map]
  },
  aliasesVerify = (map, cnt) => {
    for (let idx = 0; idx < cnt; ++idx) {
      const raw = cnt === 1 ? 'raw' : 'raw' + idx
      if (map.get(raw + '_alias') !== '/dev/vg0/anydb_' + raw)
        throw new Error('Missing or incorrect alias /dev/anydb/' + raw)
      if (map.get(raw + '_dev') !== 'anydb:anydb:660')
        throw new Error('Invalid owner or mode for /dev/anydb/' + raw)
    }
  },
  scheduleScript = (name, ip, port, old_id) => `set -euo pipefail
[[ $(hostname) == '${name}' ]] || exit 1
read -r client client_port server server_port extra <<< "\${SSH_CONNECTION:-}"
[[ "$server" == '${ip}' && "$server_port" == '${port}' && -z "$extra" ]] || exit 1
${bootGuard(old_id)}
systemd-run --unit=ops-verify-reboot --on-active=3s --timer-property=AccuracySec=1s "$(command -v systemctl)" --no-block reboot`,
  nextBoot = async (old_id, wait, readId, now, pause) => {
    const deadline = now() + wait * 1000
    while (now() < deadline) {
      const id = await readId(),
        remaining = deadline - now()
      if (remaining <= 0) break
      if (id && id !== old_id) {
        if (!BOOT_ID.test(id)) throw new Error('Invalid SSH boot ID')
        return id
      }
      await pause(Math.min(3000, remaining))
    }
    throw new Error('Timed out waiting for a new boot ID')
  }

export const rebootConfirm = (target_li, yes, wait) => {
    if (
      target_li.length !== 1 ||
      !String(target_li[0]).trim() ||
      yes !== true
    ) {
      throw new Error('--reboot requires --yes and exactly one explicit host')
    }
    waitCheck(wait)
  },
  rebootVolumeCount = (full, soft_li, cnt) => {
    if (!full || !soft_li.includes('anydb/srv')) return 0
    if (!Number.isInteger(cnt) || cnt < 1 || cnt > 16)
      throw new Error('Invalid server raw volume count')
    return cnt
  },
  rebootVerify = async (
    name,
    ip,
    port,
    wait,
    verify,
    probe,
    schedule,
    readId,
    raw_cnt,
    now = () => performance.now(),
    pause = sleep
  ) => {
    identityCheck(name, ip, port)
    const before = await verify(),
      [old_id, old_layout] = snapshot(name, before),
      disk = await probe()
    await schedule(scheduleScript(name, ip, port, old_id))
    const new_id = await nextBoot(old_id, wait, readId, now, pause),
      next_disk = await probe(),
      after = await verify(),
      [actual_id, layout, map] = snapshot(name, after)
    if (actual_id !== new_id)
      throw new Error('Boot ID changed during verification')
    aliasesVerify(map, raw_cnt)
    for (const idx of [DISK_NAME, DISK_BYTES, SECTOR_BYTES]) {
      if (next_disk[idx] !== disk[idx])
        throw new Error('Root disk changed after reboot')
    }
    if (layout.size !== old_layout.size)
      throw new Error('Disk layout changed after reboot')
    for (const [key, value] of old_layout) {
      if (!layout.has(key) || layout.get(key) !== value) {
        throw new Error('Disk field changed after reboot: ' + key)
      }
    }
    return [before, after]
  }
