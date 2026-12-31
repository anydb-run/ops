const mimeKey = (value) => value?.toLowerCase().replaceAll(/\s+/g, '')

// Match fetch's Accept header. Some CDNs inject analytics into HTML when it is absent.
export const identityHeaders = { Accept: '*/*', 'Accept-Encoding': 'identity' },
  mimeEqual = (actual, expected) =>
    actual === expected || mimeKey(actual) === mimeKey(expected),
  // B2 may percent-encode Base64 metadata. Decode exactly once and preserve '+'.
  markerRead = (headers) => {
    const value =
      headers instanceof Headers
        ? (headers.get('x-amz-meta-dist-hash') ??
          headers.get('x-bz-info-dist-hash'))
        : (headers['x-amz-meta-dist-hash'] ?? headers['x-bz-info-dist-hash'])
    if (value == null) return null
    return value.replace(/%([0-9a-f]{2})/gi, (_, hex) =>
      String.fromCharCode(parseInt(hex, 16))
    )
  }
