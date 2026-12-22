const jsonRes = (data) =>
    new Response(JSON.stringify(data, null, 2), {
      headers: { 'content-type': 'application/json; charset=utf-8' }
    }),
  monitorLoad = async () => (await import('./monitor/view.js')).default(),
  certLoad = async () => (await import('./cert/view.js')).default(),
  ROUTE_MAP = new Map([
    ['/monitor', monitorLoad],
    ['/cert', certLoad],
    [
      '/',
      async () => {
        const [monitor, cert] = await Promise.all([monitorLoad(), certLoad()])
        return {
          ok: true,
          now_min: cert.now_min,
          monitor,
          cert: { domain_li: cert.domain_li }
        }
      }
    ]
  ])

export default async (request) => {
  const { pathname } = new URL(request.url),
    handler = ROUTE_MAP.get(pathname)
  if (!handler) return new Response('Not Found', { status: 404 })
  return jsonRes(await handler())
}
