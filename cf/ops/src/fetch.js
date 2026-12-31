import OPS from '_/db/pg/OPS.js'

const jsonRes = (data) =>
    new Response(JSON.stringify(data, null, 2), {
      headers: { 'content-type': 'application/json; charset=utf-8' }
    }),
  load = (path) => {
    if (path === '/') return import('./summary.js')
    if (path === '/monitor') return import('./monitor/view.js')
    if (path === '/cert') return import('./cert/view.js')
  }

export default async (request, env) => {
  const path = new URL(request.url).pathname,
    route = await load(path)
  if (!route) return new Response('Not Found', { status: 404 })
  try {
    const hosts = path === '/cert' ? undefined : JSON.parse(env.OPS_CONFIG)[2]
    return jsonRes(await OPS((sql) => route.default(sql, hosts)))
  } catch {
    return new Response('Service unavailable', { status: 503 })
  }
}
