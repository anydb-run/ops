import { pgE, pgOne, pgQ, pgTx } from 'lib/db/pg.js'
import { taskPurge } from '../task.js'
import { uuidBuf, uuidHex } from './code.js'

// Resolve external zone IDs once per zone. Local identities survive scan reordering.
export default (sql, saas, accounts) =>
  pgTx(sql, async (tx) => {
    // A concurrent scan must not remove a zone between lookup and binding.
    await pgE(tx, 'LOCK TABLE cert.cf_zone IN EXCLUSIVE MODE')
    const zones = new Map(
        (await pgQ(tx, 'SELECT id,uuid FROM cert.cf_zone')).map(
          ([id, uuid]) => [uuidHex(uuid), id]
        )
      ),
      hosts = new Map(
        await pgQ(tx, 'SELECT domain,id FROM cert.domain WHERE active')
      ),
      // Nobody else removes bindings while the zone lock is held.
      stale = new Map(
        (
          await pgQ(tx, 'SELECT id,domain_id,zone_id FROM cert.cf_hostname')
        ).map(([id, domain, zone]) => [domain + ':' + zone, [id, domain]])
      ),
      current = new Map()
    for (const [name, zone] of saas) {
      const host = hosts.get(name),
        account = accounts[zone]
      if (!account?.[2] || !host) throw Error('Refresh Cloudflare bindings')
      const remote = account[0].toLowerCase()
      if (!zones.has(remote)) {
        const [id] = await pgOne(
          tx,
          `INSERT INTO cert.cf_zone(uuid) VALUES ($1)
        ON CONFLICT(uuid) DO UPDATE SET uuid=EXCLUDED.uuid RETURNING id`,
          [uuidBuf(remote)]
        )
        zones.set(remote, id)
      }
      const zone_id = zones.get(remote),
        k = host + ':' + zone_id,
        [id] =
          stale.get(k) ??
          (await pgOne(
            tx,
            `INSERT INTO cert.cf_hostname(domain_id,zone_id) VALUES ($1,$2)
      ON CONFLICT(domain_id,zone_id) DO UPDATE SET domain_id=EXCLUDED.domain_id RETURNING id`,
            [host, zone_id]
          ))
      current.set(name, String(id))
      stale.delete(k)
    }
    for (const [id, domain_id] of stale.values()) {
      await pgE(tx, 'DELETE FROM cert.cf_cert WHERE cf_hostname_id=$1', [id])
      await pgE(tx, 'DELETE FROM cert.cf_hostname WHERE id=$1', [id])
      await pgE(
        tx,
        `UPDATE cert.challenge_value SET expire_ts=0 WHERE record_set_id IN
      (SELECT id FROM cert.challenge_record_set WHERE domain_id=$1 AND kind=2)`,
        [domain_id]
      )
    }
    if (stale.size) await taskPurge(tx)
    if (stale.size)
      await pgE(
        tx,
        'DELETE FROM cert.cf_zone z WHERE NOT EXISTS (SELECT FROM cert.cf_hostname WHERE zone_id=z.id)'
      )
    return current
  })
