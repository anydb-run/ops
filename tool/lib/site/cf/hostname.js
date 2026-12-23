import {
  hostnameRead,
  hostnameCreate,
  hostnameReady
} from 'lib/cloud/cloudflare/saas.js'
import until from '../../esa/until.js'

const PATH = 'custom_hostnames',
  FALLBACK = PATH + '/fallback_origin',
  fallbackPlan = async (zone, entry) => {
    let row
    try {
      row = await zone(FALLBACK)
    } catch (e) {
      if (e.status !== 404) throw e
    }
    if (row?.origin && row.origin !== entry)
      throw new Error('Preserving another SaaS fallback origin')
    if (row?.status === 'active') return
    return async (apply) => {
      if (!row?.origin) {
        console.log('Cloudflare set initial fallback')
        if (apply) await zone(FALLBACK, 'PUT', { origin: entry })
      }
      if (apply)
        await until(
          () => zone(FALLBACK),
          (r) => r.origin === entry && r.status === 'active',
          'Cloudflare fallback pending'
        )
    }
  }

export const hostnamePlan = async ([zone, name, entry], domain) => {
    let row, ensure
    try {
      row = await hostnameRead(zone, domain)
      ensure = await fallbackPlan(zone, entry)
    } catch (err) {
      if (![1404, 1456].includes(err.apiCode)) throw err
      console.warn(
        name +
          ' 请在 Cloudflare 控制台的「SSL/TLS → 自定义主机名」中启用 Cloudflare for SaaS，激活后重新运行。'
      )
      return
    }
    return async (apply) => {
      await ensure?.(apply)
      if (!row) {
        console.log('Cloudflare create custom hostname')
        if (!apply) return []
        row = await hostnameCreate(zone, domain)
      }
      if (hostnameReady(row)) return [entry]
      if (row.ssl?.status !== 'active' && row.ssl?.method !== 'http')
        throw new Error('Expected managed HTTP certificate')
      // Automatic HTTP DCV begins after the customer CNAME points to the SaaS target.
      console.log('Cloudflare managed HTTP certificate pending')
      return [entry, row.id]
    }
  },
  hostnameCheck = async (zone, id, wait) => {
    const path = PATH + '/' + id,
      read = () => zone(path)
    await until(
      read,
      hostnameReady,
      'Cloudflare certificate pending; rerun to verify',
      wait
    )
  }
