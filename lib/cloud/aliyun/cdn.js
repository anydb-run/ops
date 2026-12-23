import provider from 'lib/cdn/provider.js'
import { acs3Call } from './sign.js'

export const open = (ak, sk, callFn) => {
    const req =
      callFn ??
      ((host, action, ver, param_li) =>
        acs3Call(ak, sk, host, action, ver, param_li))
    return provider(
      async ({ domain, crt, key, managed }) => {
        const { default: sync } = await import('./cdnSync.js')
        return [await sync(req, domain, crt, key, managed)]
      },
      async (now_ms, scope) => {
        const { default: clean } = await import('./cas/clean.js')
        return clean(
          req,
          now_ms,
          scope instanceof Set ? scope : scope?.managed_ids,
          scope?.domain
        )
      }
    )
  },
  CLOUD = 'aliyun',
  SERVICE = 'cdn'

export default (acct, email) => [CLOUD, SERVICE, email, acct, open]
