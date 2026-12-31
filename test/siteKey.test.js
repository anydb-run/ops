import { expect, test } from 'bun:test'
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { keyRead, keySave } from '../npm/site/key.js'
import signed from '@webc.site/s3/page.js'

test('invalid upload credentials stop before signing or writing a key file', async () => {
  const bad_li = ['not a pair', [], [1, 2], ['abc', ' '], ['abc', 'def', 'ghi']]
  for (const pair of bad_li)
    expect(() => signed('https://bucket.test', 'region', pair)).toThrow(
      'Invalid S3 credentials'
    )
})

test('credentials are private, atomically published and never overwritten', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'site-key-')),
    path = join(dir, 'bucket.json'),
    left = ['local', 'test-a'],
    right = ['local', 'test-b']
  try {
    await expect(keySave(path, ['bad'])).rejects.toThrow(
      'Invalid S3 credentials'
    )
    expect(await readdir(dir)).toEqual([])
    const result_li = await Promise.allSettled([
      keySave(path, left),
      keySave(path, right)
    ])
    expect(
      result_li.filter(({ status }) => status === 'fulfilled')
    ).toHaveLength(1)
    expect(await keyRead(path)).toEqual(
      result_li[0].status === 'fulfilled' ? left : right
    )
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect(await readdir(dir)).toEqual(['bucket.json'])
    await writeFile(path, '["mock-parsing-error"')
    await expect(keyRead(path)).rejects.toThrow(/^Cannot read S3 credentials$/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
