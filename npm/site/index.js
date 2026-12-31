import config from 'conf/s3dist/site.js'

export default (host) => {
  const row = config.find(([domain]) => domain === host)
  if (!row) throw Error('未配置发布站点 ' + host)
  const [, cdn] = row
  return {
    host,
    cdn,
    async publish(name, origin, build) {
      if (name !== host || origin !== cdn) throw Error('发布域名不匹配')
      const { default: publish } = await import('./publish.js')
      await publish(host, cdn, build)
    }
  }
}
