import { setTimeout as sleep } from 'node:timers/promises'
import { hashStart, hashEnd } from './hash.js'
import { readFile, readdir, realpath } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'

const DEFAULT_CONCURRENCY = 16,
  MAX_CONCURRENCY = 128,
  MAX_RETRIES = 5,
  RETRY_BASE_MS = 300,
  PERMANENT = new Set([
    'AccessDenied',
    'InvalidAccessKeyId',
    'InvalidArgument',
    'InvalidRequest',
    'NoSuchBucket',
    'SignatureDoesNotMatch'
  ]),
  check = (key, mime) => {
    if (
      typeof key !== 'string' ||
      !key ||
      !key.isWellFormed() ||
      key.includes('\\') ||
      key.includes('\0') ||
      key.split('/').some((part) => !part || part === '.' || part === '..')
    )
      throw Error('Unsafe path')
    if (Buffer.byteLength(key) > 1024) throw Error('S3 key exceeds 1024 bytes')
    if (typeof mime !== 'string' || !mime.trim() || /[\0\r\n]/.test(mime))
      throw Error('Missing MIME for ' + key)
  },
  // UTF-16 and UTF-8 order agree for BMP keys. Encode other sets only once.
  rowSort = (row_li) => {
    if (!row_li.some(([key]) => /[\uD800-\uDFFF]/.test(key)))
      return row_li.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return row_li
      .map((row) => {
        const [key] = row
        return [Buffer.from(key), row]
      })
      .sort(([a], [b]) => Buffer.compare(a, b))
      .map(([, row]) => row)
  },
  // Stop queued work and backoff on the first failure. Drain active PUTs.
  pool = async (item_li, parallel, task, parent) => {
    let next = 0
    const stop = new AbortController(),
      signal = parent ? AbortSignal.any([parent, stop.signal]) : stop.signal,
      run = async () => {
        try {
          while (!signal.aborted && next < item_li.length) {
            const item = item_li[next]
            ++next
            await task(item, signal)
          }
        } catch (error) {
          stop.abort(error)
        }
      }
    await Promise.all(
      Array.from({ length: Math.min(parallel, item_li.length) }, run)
    )
    signal.throwIfAborted()
  },
  // Revalidate after every asynchronous resume check and every retry. A buffer
  // may change while waiting, but the metadata must match the bytes we send.
  write = async (put, key, bytes, type, signal, expected, retryWait, reuse) => {
    for (let i = 0; !signal.aborted; ++i) {
      let stored = false
      if (reuse) {
        try {
          stored = await reuse(key, expected, type, i > 0)
        } catch (error) {
          await retryWait(key, i, error, true, signal)
          continue
        }
      }
      if (signal.aborted) return false
      if (digest(type, bytes) !== expected) throw Error('Build changed: ' + key)
      if (stored === true) return false
      try {
        await put(key, bytes, type, expected)
        return true
      } catch (error) {
        await retryWait(key, i, error, false, signal)
      }
    }
  }

export const concurrency = (value = DEFAULT_CONCURRENCY) => {
    if (!Number.isSafeInteger(value) || value < 1 || value > MAX_CONCURRENCY)
      throw Error('Invalid concurrency (1–' + MAX_CONCURRENCY + ')')
    return value
  },
  digest = (mime, bytes) => hashEnd(hashStart(mime).update(bytes)),
  memoryInventory = (file_map) => {
    const row_li = Array.from(file_map, ([key, [bytes, mime]]) => {
      check(key, mime)
      return [key, digest(mime, bytes), mime]
    })
    return rowSort(row_li)
  },
  diskInventory = async (root, type) => {
    const file_li = await readdir(root, {
        recursive: true,
        withFileTypes: true
      }),
      row_li = []
    for (const item of file_li) {
      if (item.isDirectory()) continue
      if (!item.isFile()) throw Error('Unexpected file in build')
      const path = join(item.parentPath, item.name),
        key = relative(root, path).replaceAll(sep, '/'),
        mime = type(key)
      check(key, mime)
      row_li.push([key, null, mime])
    }
    await pool(row_li, DEFAULT_CONCURRENCY, async (row) => {
      const [key, , mime] = row
      row[1] = digest(mime, await readFile(join(root, key)))
    })
    return rowSort(row_li)
  },
  upload = (put, file_map, row_li, ...option_li) =>
    transfer(
      put,
      (key, mime) => {
        const [bytes, type] = file_map.get(key)
        if (type !== mime) throw Error('Changed MIME: ' + key)
        return bytes
      },
      row_li,
      ...option_li
    ),
  diskUpload = async (put, root, row_li, ...option_li) => {
    const base = await realpath(root),
      read = async (key) => {
        const path = join(base, key)
        if ((await realpath(path)) !== path)
          throw Error('Unexpected link: ' + key)
        return readFile(path)
      }
    return transfer(put, read, row_li, ...option_li)
  }

const transfer = async (
  put,
  read,
  row_li,
  parallel = DEFAULT_CONCURRENCY,
  uploaded,
  retrying,
  reuse,
  signal
) => {
  concurrency(parallel)
  const seen = new Set()
  for (const [key, , mime] of row_li) {
    check(key, mime)
    if (seen.has(key)) throw Error('Duplicate key: ' + key)
    seen.add(key)
  }
  if (!row_li.length) return
  let resume = 0
  const wait = async (signal, until = 0) => {
      // A sibling can extend the shared pause while a retry is sleeping.
      for (;;) {
        signal.throwIfAborted()
        const left = Math.max(resume, until) - performance.now()
        if (left <= 0) return
        await sleep(Math.ceil(left), undefined, { signal })
      }
    },
    retryWait = async (key, index, error, checking, signal) => {
      signal.throwIfAborted()
      const code = error?.code
      if (index >= MAX_RETRIES || PERMANENT.has(code)) {
        const reason = PERMANENT.has(code) ? code : 'retry limit'
        throw Error(
          (checking ? 'S3 check failed ' : 'S3 write failed ') +
            key +
            ' ' +
            reason
        )
      }
      const delay = RETRY_BASE_MS * (2 ** index + Math.random()),
        until = performance.now() + delay
      if (code === 'SlowDown' || code === 'TooManyRequests')
        resume = Math.max(resume, until)
      retrying?.(key, index + 1, delay)
      await wait(signal, until)
    }
  await pool(
    row_li,
    parallel,
    async ([key, expected, mime], signal) => {
      if (resume > performance.now()) await wait(signal)
      const start = performance.now(),
        bytes = await read(key, mime)
      if (
        await write(put, key, bytes, mime, signal, expected, retryWait, reuse)
      )
        uploaded?.(key, Buffer.byteLength(bytes), performance.now() - start)
    },
    signal
  )
}
