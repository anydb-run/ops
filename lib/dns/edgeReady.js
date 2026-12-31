import edgeRequest from 'lib/http/edgeRequest.js'

// A valid edge certificate does not imply a working upstream TLS connection.
export default async (ip, host, asset, path = '/', signal) => {
  try {
    const timeout = AbortSignal.timeout(8000),
      res = await edgeRequest(
        host,
        ip,
        path,
        'HEAD',
        signal ? AbortSignal.any([signal, timeout]) : timeout
      ),
      { statusCode: status, headers } = res
    res.resume()
    return asset
      ? status === 200 || status === 404
      : status === 200 &&
          /^text\/html(?:;|$)/i.test(headers['content-type'] ?? '')
  } catch {
    return false
  }
}
