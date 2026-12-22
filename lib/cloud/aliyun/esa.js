import provider from 'lib/cdn/provider.js'

export const CLOUD = 'aliyun',
  SERVICE = 'esa',
  open = (ak, sk) =>
    provider(async ({ domain, crt, key }) => {
      const { default: api } = await import('./esaApi.js'),
        { certSync } = await import('./esaCert.js')
      try {
        return [await certSync(api(ak, sk), domain, crt, key)]
      } catch (err) {
        throw new Error(
          'ESA certificate sync failed: ' + (err.code ?? 'unknown')
        )
      }
    })

export default (acct, email) => [CLOUD, SERVICE, email, acct, open]
