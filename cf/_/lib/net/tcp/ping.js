import {
  RETRY_COUNT,
  RETRY_DELAY_MS,
  RETRY_MAX,
  RETRY_OK,
  RETRY_VAL,
  RETRY_WAIT,
  retryWrap
} from 'lib/retry.js'

const TCP_PING_TIMEOUT = 10000,
  TCP_PING_MAX_RETRY = 3,
  TCP_PING_RETRY_DELAY = 200,
  tcpPingOnce = async (
    connectFn,
    host,
    port = TCP_PING_PORT,
    timeout_ms = TCP_PING_TIMEOUT
  ) => {
    const start_ms = Date.now()
    let socket = null,
      timer = null
    try {
      socket = connectFn({ hostname: host, port })
      const timeout_promise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('tcp timeout'))
        }, timeout_ms)
      })
      await Promise.race([socket.opened, timeout_promise])
      return Math.max(0, Date.now() - start_ms)
    } catch {
      return TCP_PING_FAIL
    } finally {
      if (timer !== null) clearTimeout(timer)
      try {
        await socket?.close()
      } catch {
        // ignore close error after timeout or failed handshake
      }
    }
  }

export const TCP_PING_PORT = 22,
  TCP_PING_FAIL = -1,
  TCP_PING_MS = RETRY_VAL,
  TCP_PING_RETRY = RETRY_COUNT,
  tcpPingWithConnect = (
    connectFn,
    host,
    port = TCP_PING_PORT,
    timeout_ms = TCP_PING_TIMEOUT,
    max_retry = TCP_PING_MAX_RETRY,
    delay_ms = TCP_PING_RETRY_DELAY,
    waitFn
  ) => {
    const opt_li = [
      [RETRY_MAX, max_retry],
      [RETRY_DELAY_MS, delay_ms],
      [RETRY_OK, (ms) => ms !== TCP_PING_FAIL]
    ]
    if (waitFn) opt_li.push([RETRY_WAIT, waitFn])
    return retryWrap(tcpPingOnce, opt_li)(connectFn, host, port, timeout_ms)
  },
  tcpPing = async (
    host,
    port = TCP_PING_PORT,
    timeout_ms = TCP_PING_TIMEOUT,
    max_retry = TCP_PING_MAX_RETRY,
    delay_ms = TCP_PING_RETRY_DELAY
  ) => {
    const { connect } = await import('cloudflare:sockets')
    return await tcpPingWithConnect(
      connect,
      host,
      port,
      timeout_ms,
      max_retry,
      delay_ms
    )
  }
