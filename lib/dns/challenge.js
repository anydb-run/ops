export const ACME_RR = '_acme-challenge',
  dohTxtReady = async (fqdn, expected_li) => {
    const url =
        'https://dns.google/resolve?name=' +
        encodeURIComponent(fqdn) +
        '&type=TXT',
      res = await fetch(url, { signal: AbortSignal.timeout(8000) })
    if (!res.ok) return false
    const { Answer: answer_li = [] } = await res.json(),
      found_set = new Set(
        answer_li
          .filter((item) => item.type === 16)
          .map((item) => String(item.data ?? '').replace(/^"|"$/g, ''))
      )
    return expected_li.every((val) => found_set.has(val))
  }
