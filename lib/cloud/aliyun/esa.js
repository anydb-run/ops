import provider from 'lib/cdn/provider.js'

export const CLOUD = 'aliyun',
  SERVICE = 'esa',
  open = (ak, sk, call) =>
    provider(
      async ({ domain, crt, key }) => {
        const { default: api } = await import('./esaApi.js'),
          { certSync } = await import('./esaCert.js')
        try {
          return [await certSync(call ?? api(ak, sk), domain, crt, key)]
        } catch (err) {
          throw new Error(
            'ESA certificate sync failed: ' + (err.code ?? 'unknown')
          )
        }
      },
      async (now_ms, { domain }) => {
        const { default: api } = await import('./esaApi.js'),
          { default: clean } = await import('./esa/clean.js')
        return clean(call ?? api(ak, sk), now_ms, { domain })
      }
    )

export default (acct, email) => [CLOUD, SERVICE, email, acct, open]
