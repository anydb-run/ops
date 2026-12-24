import api from 'lib/cloud/cloudflare/api.js'
import { configLoad } from 'lib/conf.js'
import { basename } from 'node:path'

export const siteRequest =
    ({ CF_TOKEN, CF_GLOBAL_KEY, CF_MAIL }, request = api) =>
    async (path, ...args) => {
      try {
        return await request(CF_TOKEN, path, ...args)
      } catch (e) {
        if (!e.accessDenied || !CF_GLOBAL_KEY || !CF_MAIL) throw e
        return request([CF_MAIL, CF_GLOBAL_KEY], path, ...args)
      }
    },
  zoneOpen = async (file) => {
    const { ACCOUNT } = await configLoad(file),
      account = await configLoad(ACCOUNT),
      { CF_ID } = account,
      req = siteRequest(account),
      name = basename(file).slice(0, -3),
      rows = await req('/zones?name=' + name + '&account.id=' + CF_ID),
      [row] = rows
    if (
      rows.length !== 1 ||
      row.status !== 'active' ||
      row.name !== name ||
      row.account.id !== CF_ID
    )
      throw new Error('Cloudflare zone mismatch')
    const zone = (path, ...args) =>
      req('/zones/' + row.id + '/' + path, ...args)
    return [zone, name, row.id]
  }
