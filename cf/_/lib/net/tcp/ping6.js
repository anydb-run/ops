import { tcpPing, tcpPingWithConnect } from './ping.js'

export const host6Format = (host) =>
    host.startsWith('[') ? host : '[' + host + ']',
  tcpPing6WithConnect = (
    connectFn,
    host,
    port,
    timeout_ms,
    max_retry,
    delay_ms,
    waitFn
  ) =>
    tcpPingWithConnect(
      connectFn,
      host6Format(host),
      port,
      timeout_ms,
      max_retry,
      delay_ms,
      waitFn
    )

export default (host, port, timeout_ms, max_retry, delay_ms) =>
  tcpPing(host6Format(host), port, timeout_ms, max_retry, delay_ms)
