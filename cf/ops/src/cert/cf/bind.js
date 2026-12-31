import { uuidKey } from './code.js'

// Send only public zone identifiers. Credentials stay in the Worker.
export default (saas, accounts) =>
  JSON.stringify(
    saas.map(([name, zone]) => {
      const account = accounts[zone]
      if (!account?.[2]) throw Error('Refresh Cloudflare bindings')
      return [name, uuidKey(account[0])]
    })
  )
