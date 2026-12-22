import { describe, expect, test } from 'bun:test'
import {
  RETRY_COUNT,
  RETRY_DELAY_MS,
  RETRY_MAX,
  RETRY_OK,
  RETRY_VAL,
  RETRY_WAIT,
  retryRun,
  retryWrap
} from 'lib/retry.js'

describe('retryRun', () => {
  test('returns [val, 0] when first attempt succeeds', async () => {
    const res = await retryRun(async () => 'ok')
    expect(res[RETRY_VAL]).toBe('ok')
    expect(res[RETRY_COUNT]).toBe(0)
  })

  test('retries based on RETRY_OK predicate and returns retry count', async () => {
    let calls = 0
    const wait_li = [],
      res = await retryRun(async () => {
        ++calls
        return calls < 3 ? -1 : 42
      }, [
        [RETRY_MAX, 3],
        [RETRY_DELAY_MS, 50],
        [RETRY_OK, (val) => val >= 0],
        [
          RETRY_WAIT,
          async (ms) => {
            wait_li.push(ms)
          }
        ]
      ])
    expect(res).toEqual([42, 2])
    expect(calls).toBe(3)
    expect(wait_li).toEqual([50, 50])
  })

  test('returns last failing value and max_retry when exhausted', async () => {
    let calls = 0
    const wait_li = [],
      res = await retryRun(async () => {
        ++calls
        return -1
      }, [
        [RETRY_MAX, 3],
        [RETRY_DELAY_MS, (attempt) => (attempt + 1) * 10],
        [RETRY_OK, (val) => val >= 0],
        [
          RETRY_WAIT,
          async (ms) => {
            wait_li.push(ms)
          }
        ]
      ])
    expect(res).toEqual([-1, 3])
    expect(calls).toBe(4)
    expect(wait_li).toEqual([10, 20, 30])
  })

  test('recovers from transient errors and rethrows when exhausted', async () => {
    let calls = 0
    const recovered = await retryRun(async () => {
      ++calls
      if (calls === 1) throw new Error('temp')
      return 'fine'
    }, [
      [RETRY_MAX, 2],
      [RETRY_WAIT, async () => {}]
    ])
    expect(recovered).toEqual(['fine', 1])

    let fail_calls = 0
    await expect(
      retryRun(async () => {
        ++fail_calls
        throw new Error('fatal')
      }, [
        [RETRY_MAX, 2],
        [RETRY_WAIT, async () => {}]
      ])
    ).rejects.toThrow('fatal')
    expect(fail_calls).toBe(3)
  })

  test('throws on unknown option key', async () => {
    await expect(retryRun(async () => 1, [[999, 1]])).rejects.toThrow(
      'Unknown retry option key: 999'
    )
  })
})

describe('retryWrap', () => {
  test('wraps function preserving positional args and returning [val, retry]', async () => {
    let n = 0
    const add = retryWrap(
      async (a, b) => {
        ++n
        if (n < 2) throw new Error('flaky')
        return a + b
      },
      [
        [RETRY_MAX, 2],
        [RETRY_WAIT, async () => {}]
      ]
    )
    expect(await add(10, 20)).toEqual([30, 1])
  })
})
