import provider from 'lib/cdn/provider.js'
import aliCasExpiredClean from './casClean.js'
import aliCdnSync from './cdnSync.js'
import { acs3Call } from './sign.js'

export const open = (ak, sk, callFn) => {
    const req =
      callFn ??
      ((host, action, ver, param_li) =>
        acs3Call(ak, sk, host, action, ver, param_li))
    return provider(
      async ({ domain, crt, key, managed }) => [
        await aliCdnSync(req, domain, crt, key, managed)
      ],
      (now_ms) => aliCasExpiredClean(req, now_ms)
    )
  },
  CLOUD = 'aliyun',
  SERVICE = 'cdn'

export default (acct, email) => [CLOUD, SERVICE, email, acct, open]
