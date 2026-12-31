import { request } from 'node:https'
import { identityHeaders } from './dist.js'

// Connect to the selected node while checking the certificate for the public host.
export default (host, ip, path, method, signal) =>
  new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: ip || host,
        servername: host,
        headers: { Host: host, ...identityHeaders },
        path,
        method,
        agent: false,
        signal
      },
      resolve
    )
    req.once('error', reject)
    req.end()
  })
