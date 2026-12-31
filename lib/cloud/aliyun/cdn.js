import provider from 'lib/cdn/provider.js'
import { acs3Call } from './sign.js'

export const open = (ak, sk, call) => {
    const request =
      call ??
      ((host, action, version, params) =>
        action === 'SetCdnDomainSSLCertificate'
          ? acs3Call(ak, sk, host, action, version, params)
          : acs3Call(ak, sk, host, action, version, [], 'POST', params))
    let snapshot
    return provider(
      async ({ domain, crt, key, domains }) => {
        const { default: sync, inventory } = await import('./cdnSync.js')
        if (domains) snapshot ??= inventory(request, domains)
        return [await sync(request, domain, crt, key, snapshot)]
      },
      async (_, domains) => {
        const { default: clean } = await import('./cas/clean.js')
        await clean(request, domains)
      }
    )
  },
  CLOUD = 'aliyun',
  SERVICE = 'cdn'
export default (acct, owner) => [CLOUD, SERVICE, owner, acct, open]
