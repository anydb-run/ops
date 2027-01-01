import { expect, test } from 'bun:test'
import verifier from '../soft/flat/verify.js'
import config from '../soft/flat/config.js'

test('probe results bind address family, path and domain and expire each tick', async () => {
  const signal = new AbortController().signal,
    addresses = [['104.21.16.1'], ['2606:4700:3030::1']],
    paths = ['/', '/zh'],
    calls = [],
    check = async (ip, domain, asset, path) => {
      calls.push([ip, domain, asset, path])
      return !(ip.includes(':') && path === '/zh')
    },
    run = verifier(check)
  expect(await run('example.org', addresses, signal, paths)).toBe(false)
  expect(await run('example.org', addresses, signal, paths)).toBe(false)
  expect(calls.length).toBe(4)
  expect(await run('other.test', addresses, signal)).toBe(true)
  expect(await verifier(check)('example.org', addresses, signal)).toBe(true)
  expect(calls.length).toBe(8)
  expect(await run('other.test', addresses, signal, [])).toBe(false)
  for (const path_li of [
    ['/zh'],
    ['/', '/'],
    ['/', '/../'],
    ['/', '//path'],
    ['/', '/a', '/b', '/c', '/d']
  ])
    expect(await run('other.test', addresses, signal, path_li)).toBe(false)
  expect(calls.length).toBe(8)
  await expect(run('other.test', [['127.0.0.1'], []], signal)).rejects.toThrow()
})

test('only apex routes need credentials and the provider stays on each line', async () => {
  const keys = ['id', 'key'],
    result = await config(
      [
        [
          'example.org',
          'ref',
          null,
          null,
          [['example.org', 'CN', 3]],
          null,
          false,
          [['CN', 'edge.test', '203.0.113.0/24']]
        ],
        ['assets.test']
      ],
      async () => ({ default: keys })
    )
  expect(result).toEqual([
    ['example.org', keys, [['CN', 'edge.test', '203.0.113.0/24', 3]], ['/']]
  ])
})
