import { expect, test } from 'bun:test'
import { BinSet } from '@3-/binset'
import { listObjects, requestNew } from '@webc.site/s3/origin.js'
import { keyHash, snapEncode, snapKeysInto } from '@webc.site/s3/snap.js'
import run from '../soft/gc/run.js'

test('GC merges multi-site snapshots, paginates ListObjectsV2, protects .dist/ and respects 30-day cutoff', async () => {
  const now = Date.now(),
    old_iso = new Date(now - 31 * 86400 * 1000).toISOString(),
    fresh_iso = new Date(now - 5 * 86400 * 1000).toISOString(),
    xmlEscape = (text) =>
      text
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;'),
    objects = [
      ['.dist/webc.site', old_iso],
      ['.dist/anydb.run', old_iso],
      ['site1-live', old_iso],
      ['site2-live', old_iso],
      ['fresh-orphan', fresh_iso],
      ['old-orphan', old_iso],
      ['a&b/old', old_iso],
      ['locked-old', old_iso]
    ],
    deletes = [],
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const url = new URL(req.url)
        if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
          const token = url.searchParams.get('continuation-token'),
            page = token ? objects.slice(4) : objects.slice(0, 4),
            body = page
              .map(
                ([key, ts]) =>
                  `<Contents><Key>${xmlEscape(key)}</Key><LastModified>${ts}</LastModified></Contents>`
              )
              .join('')
          return new Response(
            `<ListBucketResult><IsTruncated>${!token}</IsTruncated>` +
              (token
                ? ''
                : '<NextContinuationToken>p&amp;2</NextContinuationToken>') +
              body +
              '</ListBucketResult>',
            { headers: { 'content-type': 'application/xml' } }
          )
        }
        if (req.method === 'DELETE') {
          const key = decodeURIComponent(url.pathname.slice(1))
          deletes.push(key)
          if (key === 'locked-old') return new Response(null, { status: 403 })
          return new Response(null, { status: 204 })
        }
        return new Response(null, { status: 404 })
      }
    }),
    endpoint = server.url.origin,
    live_keys = new BinSet()
  try {
    snapKeysInto(
      snapEncode([Buffer.alloc(32, 1)], [keyHash(endpoint, 'site1-live')]),
      live_keys
    )
    snapKeysInto(
      snapEncode([Buffer.alloc(32, 2)], [keyHash(endpoint, 'site2-live')]),
      live_keys
    )
    const result = await run(
      endpoint,
      () => listObjects(endpoint, 'us-east-1', ['demo', 'test']),
      requestNew(endpoint, 'us-east-1', ['demo', 'test']),
      live_keys,
      now - 30 * 86400 * 1000
    )
    expect(result).toEqual([2, 1])
    expect(deletes.sort()).toEqual(['a&b/old', 'locked-old', 'old-orphan'])

    // Even with force (cutoff_ms = 0), .dist/ snapshots are never deleted.
    deletes.length = 0
    const forced = await run(
      endpoint,
      () => listObjects(endpoint, 'us-east-1', ['demo', 'test']),
      requestNew(endpoint, 'us-east-1', ['demo', 'test']),
      live_keys,
      0
    )
    expect(forced).toEqual([3, 1])
    expect(deletes.sort()).toEqual([
      'a&b/old',
      'fresh-orphan',
      'locked-old',
      'old-orphan'
    ])
    objects[0] = ['invalid-date', 'invalid']
    await expect(
      listObjects(endpoint, 'us-east-1', ['demo', 'test']).next()
    ).rejects.toThrow('Invalid S3 LastModified')
  } finally {
    live_keys.free()
    server.stop(true)
  }
})
