import { provider } from 'lib/cdn/purge.js'
import { snapshot, submitted } from './queue.js'

// A zone may serve several sites and both priority lanes.
const zoneOpen = async (db, kind, credential) => {
  let covered = new Set(),
    pending
  const { limit, open, purge, purgeAll, quota } = await provider(kind),
    client = open(credential),
    host_li = [],
    refresh = async () => {
      // Freeze IDs before the request. A newer release must send its own purge.
      const [ids, ready_li] = await snapshot(db, host_li, kind)
      await purgeAll(client)
      covered = ids
      console.log('zone purge accepted', kind, host_li.join(','), ids.size)
      await submitted(db, kind, ids, ready_li)
    },
    cover = async (row_li) => {
      if (pending) await pending
      if (row_li.every(([id]) => covered.has(id))) return
      pending = refresh()
      try {
        await pending
      } finally {
        pending = undefined
      }
    },
    submit = async (url_li, row_li) => {
      if (pending) await pending
      const targets = covered.size
        ? url_li.filter((_, i) => !covered.has(row_li[i][0]))
        : url_li
      if (targets.length) {
        try {
          await purge(client, targets)
        } catch (err) {
          if (!quota(err)) throw err
          await cover(row_li)
        }
      }
    },
    // Consume coverage once, even when a new URL in this batch failed.
    consume = (id) => covered.delete(id)
  return [host_li, [limit, submit, consume]]
}

export default (db) => {
  const zones = new Map()
  return async (host, kind, credential) => {
    const [zone] = credential,
      key = kind + ':' + zone
    if (!zones.has(key)) zones.set(key, zoneOpen(db, kind, credential))
    const [host_li, submit] = await zones.get(key)
    host_li.push(host)
    return submit
  }
}
