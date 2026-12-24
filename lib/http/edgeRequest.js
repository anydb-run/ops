import { request } from 'node:https'

// Connect to the selected node while checking the certificate for the public host.
export default (host, ip, path, method, signal) =>
  new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: ip || host,
        servername: host,
        headers: { Host: host, 'Accept-Encoding': 'identity' },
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
