import { describe, expect, test } from 'bun:test'
import {
  TCP_PING_FAIL,
  TCP_PING_MS,
  TCP_PING_PORT,
  TCP_PING_RETRY
} from '_/lib/net/tcp/ping.js'
import { tcpPing4WithConnect } from '_/lib/net/tcp/ping4.js'
import { host6Format, tcpPing6WithConnect } from '_/lib/net/tcp/ping6.js'

describe('tcpPing4WithConnect', () => {
  test('passes raw ipv4 and returns [ms, 0] closing socket', async () => {
    let seen_opts = null,
      closed = 0
    const connectFn = (opts) => {
        seen_opts = opts
        return {
          opened: Bun.sleep(5),
          close: async () => {
            ++closed
          }
        }
      },
      res = await tcpPing4WithConnect(
        connectFn,
        '198.51.100.10',
        TCP_PING_PORT,
        500,
        3,
        0
      )
    expect(seen_opts).toEqual({ hostname: '198.51.100.10', port: 22 })
    expect(res[TCP_PING_MS]).toBeGreaterThanOrEqual(0)
    expect(res[TCP_PING_RETRY]).toBe(0)
    expect(closed).toBe(1)
  })

  test('retries transient failures and returns retry count when succeeding', async () => {
    let attempts = 0,
      closed = 0
    const wait_li = [],
      connectFn = () => {
        ++attempts
        return {
          opened:
            attempts < 3 ? Promise.reject(new Error('reset')) : Bun.sleep(2),
          close: async () => {
            ++closed
          }
        }
      },
      res = await tcpPing4WithConnect(
        connectFn,
        '198.51.100.10',
        22,
        500,
        3,
        200,
        async (ms) => {
          wait_li.push(ms)
        }
      )
    expect(res[TCP_PING_MS]).toBeGreaterThanOrEqual(0)
    expect(res[TCP_PING_RETRY]).toBe(2)
    expect(attempts).toBe(3)
    expect(closed).toBe(3)
    expect(wait_li).toEqual([200, 200])
  })

  test('returns [-1, 3] after exhausting 3 retries on timeout', async () => {
    let attempts = 0,
      closed = 0
    const connectFn = () => {
        ++attempts
        return {
          opened: new Promise(() => {}),
          close: async () => {
            ++closed
          }
        }
      },
      res = await tcpPing4WithConnect(
        connectFn,
        '192.0.2.1',
        22,
        15,
        3,
        0,
        async () => {}
      )
    expect(res).toEqual([TCP_PING_FAIL, 3])
    expect(attempts).toBe(4)
    expect(closed).toBe(4)
  })
})

describe('tcpPing6WithConnect', () => {
  test('wraps bare ipv6 literal in brackets and preserves bracketed input', async () => {
    expect(host6Format('2001:db8:4651::1')).toBe('[2001:db8:4651::1]')
    expect(host6Format('[2001:db8:4651::1]')).toBe('[2001:db8:4651::1]')
    const seen_li = [],
      connectFn = (opts) => {
        seen_li.push(opts)
        return {
          opened: Bun.sleep(2),
          close: async () => {}
        }
      },
      res = await tcpPing6WithConnect(
        connectFn,
        '2001:db8:4651::1',
        22,
        500,
        3,
        0
      )
    expect(seen_li).toEqual([{ hostname: '[2001:db8:4651::1]', port: 22 }])
    expect(res[TCP_PING_MS]).toBeGreaterThanOrEqual(0)
    expect(res[TCP_PING_RETRY]).toBe(0)
  })
})
