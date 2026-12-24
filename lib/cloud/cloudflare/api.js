const CF_API_BASE = 'https://api.cloudflare.com/client/v4',
  cfReq = async (token, path, method = 'GET', body) => {
    const headers = Array.isArray(token)
        ? { 'X-Auth-Email': token[0], 'X-Auth-Key': token[1] }
        : { Authorization: 'Bearer ' + token },
      init = {
        method,
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(15000)
      }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    const res = await fetch(CF_API_BASE + path, init),
      data = await res.json().catch(() => null)
    if (!res.ok || !data?.success) {
      const errors = Array.isArray(data?.errors) ? data.errors : [],
        detail = errors
          .map((item) => item.code)
          .filter(Number.isInteger)
          .join('; '),
        hint =
          res.status === 403 && path.includes('/hyperdrive/')
            ? ' (CF_TOKEN is missing Account > Hyperdrive > Edit permission)'
            : '',
        err = new Error(
          'Cloudflare API ' +
            method +
            ' failed (' +
            res.status +
            '): ' +
            (detail || 'Invalid API response') +
            hint
        )
      err.status = res.status
      err.apiCode = errors[0]?.code
      err.accessDenied =
        res.status === 403 &&
        errors.some(
          ({ code, message }) =>
            code === 10000 || message === 'request is not authorized'
        )
      throw err
    }
    return data.result
  }

export default cfReq
