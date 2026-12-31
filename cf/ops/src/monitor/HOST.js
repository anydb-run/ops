import { HOST_IPV4, HOST_IPV6, HOST_NAME, HOST_PORT } from 'lib/host/flat.js'

export const confTargetLi = (conf_host_li) => {
  const out_li = []
  conf_host_li.forEach((item) => {
    const name = item[HOST_NAME],
      ipv4 = item[HOST_IPV4],
      ipv6 = item[HOST_IPV6],
      port = item[HOST_PORT]
    if (ipv4) out_li.push([name, 4, ipv4, port])
    if (ipv6) out_li.push([name, 6, ipv6, port])
  })
  return out_li
}
