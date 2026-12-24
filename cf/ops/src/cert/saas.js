import { open } from 'lib/cloud/cloudflare/saas.js'
import { CDN_SYNC } from 'lib/cdn/provider.js'
import { pgE, pgQ } from 'lib/db/pg.js'
import api from 'lib/cloud/cloudflare/api.js'
import { HOST, SSL, encode, uuidKey, uuidText } from './cf/code.js'
import bindingJson from './cf/bind.js'

const LEASE = 5,
  BATCH = 4,
  PROVIDER = -1,
  INVALID = -2,
  MAX_INT = 2147483647,
  minute = (value) =>
    value == null || (Number.isInteger(value) && Math.abs(value) <= MAX_INT),
  check = async (provider, min, [id, domain, zone, uuid, last]) => {
    let stage = PROVIDER
    try {
      const previous = uuid ? uuidText(uuid) : null,
        [, [remote, host, ssl, expire, next, validation], owner] =
          await provider(domain, zone)[CDN_SYNC]({
            domain,
            min,
            previous,
            last
          })
      stage = INVALID
      // Reject malformed results before they can abort the whole batch.
      if (
        (owner != null &&
          (typeof owner !== 'string' ||
            owner.length > 255 ||
            owner.includes('\0'))) ||
        !minute(expire) ||
        !minute(validation) ||
        !minute(next) ||
        !(next > min)
      )
        throw Error('Invalid hostname state')
      return [
        id,
        0,
        uuidKey(remote),
        encode(HOST, host),
        encode(SSL, ssl),
        expire,
        next,
        validation,
        owner || null
      ]
    } catch (err) {
      const code = Number(err?.apiCode ?? err?.status)
      return [
        id,
        Number.isInteger(code) && code > 0 && code <= MAX_INT ? code : stage
      ]
    }
  },
  saasBatch = async (sql, min, provider, conf) => {
    const lease = min + LEASE,
      due = await pgQ(sql, 'SELECT * FROM cert.cf_claim($1,$2,$3,$4::jsonb)', [
        min,
        lease,
        BATCH,
        conf
      ])
    if (!due.length) return
    const result_li = await Promise.all(
      due.map((row) => check(provider, min, row))
    )
    await pgE(sql, 'SELECT cert.cf_finish($1,$2,$3::jsonb)', [
      min,
      lease,
      JSON.stringify(result_li)
    ])
    const failed = result_li.find(([, code]) => code)
    if (failed)
      throw Error('Cloudflare certificate sync failed (' + failed[1] + ')')
  }

export const syncDue = (sql, accounts, saas, min, request = api) => {
  const zones = new Map(saas),
    // An incomplete secret must not unbind healthy zones. Fail only the
    // affected hosts after claiming them, so later batches can progress.
    conf = saas.every(([, zone]) => accounts[zone]?.[2])
      ? bindingJson(saas, accounts)
      : null,
    provider = (hostname, zone_id) => {
      const account = accounts[zones.get(hostname)]
      if (!account?.[2] || zone_id !== uuidKey(account[0]))
        throw Error('Zone changed')
      return open((path, ...args) =>
        request(
          [account[1], account[2]],
          '/zones/' + zone_id + '/' + path,
          ...args
        )
      )
    }
  return saasBatch(sql, min, provider, conf)
}
