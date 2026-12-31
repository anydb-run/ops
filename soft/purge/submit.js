import { provider } from 'lib/cdn/purge.js'
import errorCode from '../lib/bun/errorCode.js'
import { snapshot, submitted } from './queue.js'

// A zone may serve several sites and both priority lanes.
const zoneOpen = async (db, kind, credential) => {
  let covered = new Map(),
    pending
  const { limit, open, purge, purgeAll, quota } = await provider(kind),
    client = open(credential),
    host_li = [],
    matches = ([id, token]) => covered.get(id) === token,
    refresh = async () => {
      // Freeze IDs before the request. A newer release must send its own purge.
      const [leases, ready_li] = await snapshot(db, host_li, kind),
        mode = await purgeAll(client, host_li)
      covered = leases
      console.log(
        'zone purge accepted',
        kind,
        host_li.join(','),
        leases.size + ready_li.length,
        typeof mode === 'string' ? mode : 'all'
      )
      try {
        await submitted(db, kind, ready_li)
      } catch (err) {
        // Leased tasks can still succeed, so the normal failure log may be empty.
        console.warn(
          'purge.failure',
          'stage=cover',
          'host=' + host_li.join(','),
          'reason=' + errorCode(err)
        )
        throw err
      }
    },
    cover = async (row_li) => {
      while (pending) await pending
      if (row_li.every(matches)) return
      pending = refresh()
      try {
        await pending
      } finally {
        pending = undefined
      }
    },
    submit = async (url_li, row_li) => {
      while (pending) await pending
      const targets = covered.size
        ? url_li.filter((_, i) => !matches(row_li[i]))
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
    consume = (row) => matches(row) && covered.delete(row[0])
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
