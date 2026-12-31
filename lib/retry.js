const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  optParse = (opt_li) => {
    const out = [3, 0, null, sleep]
    opt_li.forEach(([key, val]) => {
      const idx = key - 1
      if (idx < 0 || idx > 3) {
        throw new Error('Unknown retry option key: ' + key)
      }
      out[idx] = val
    })
    return out
  },
  delayCalc = (delay, attempt) =>
    typeof delay === 'function' ? delay(attempt) : delay

export const RETRY_VAL = 0,
  RETRY_COUNT = 1,
  RETRY_MAX = 1,
  RETRY_DELAY_MS = 2,
  RETRY_OK = 3,
  RETRY_WAIT = 4,
  retryRun = async (fn, opt_li = []) => {
    const [max_retry, delay, okCheck, waitFn] = optParse(opt_li)
    for (let attempt = 0; attempt <= max_retry; ++attempt) {
      let ok = false,
        val
      try {
        val = await fn(attempt)
        ok = true
      } catch (err) {
        if (attempt === max_retry) throw err
      }
      if (ok && (!okCheck || okCheck(val) || attempt === max_retry)) {
        return [val, attempt]
      }
      const ms = delayCalc(delay, attempt)
      if (ms > 0) await waitFn(ms)
    }
  },
  retryWrap =
    (fn, opt_li = []) =>
    (...arg_li) =>
      retryRun(() => fn(...arg_li), opt_li)
