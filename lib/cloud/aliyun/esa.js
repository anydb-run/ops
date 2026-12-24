import provider from 'lib/cdn/provider.js'

export const CLOUD = 'aliyun',
  SERVICE = 'esa',
  open = (ak, sk, call) =>
    provider(
      async ({ domain, crt, key }) => {
        const { default: api } = await import('./esaApi.js'),
          { default: certSync } = await import('./esa/sync.js')
        return [await certSync(call ?? api(ak, sk), domain, crt, key)]
      },
      async (now_ms, domains) => {
        const { default: api } = await import('./esaApi.js'),
          { default: clean } = await import('./esa/clean.js')
        const request = call ?? api(ak, sk)
        for (const domain of domains) {
          try {
            await clean(request, now_ms, domain)
          } catch {
            console.warn('ESA cleanup failed')
          }
        }
      }
    )

export default (acct, email) => [CLOUD, SERVICE, email, acct, open]
