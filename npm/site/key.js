import { link, open, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'

export const keyPath = (bucket) => {
    if (!/^[a-z0-9][a-z0-9.-]+[a-z0-9]$/.test(bucket))
      throw Error('Invalid S3 bucket')
    return import.meta.dirname + '/../../conf/s3dist/' + bucket + '.json'
  },
  keyCheck = (pair) => {
    if (!Array.isArray(pair) || pair.length !== 2)
      throw Error('Invalid S3 credentials')
    for (const value of pair)
      if (typeof value !== 'string' || !value || /\s/.test(value))
        throw Error('Invalid S3 credentials')
    return pair
  },
  keyRead = async (file) => {
    try {
      return keyCheck(await Bun.file(file).json())
    } catch {
      // Never surface the JSON parser's input excerpt or local path.
      throw Error('Cannot read S3 credentials')
    }
  },
  bucketAccess = async (endpoint) => {
    const { hostname, pathname } = new URL(endpoint)
    return [hostname.split('.')[1], await keyRead(keyPath(pathname.slice(1)))]
  },
  keySave = async (file, pair) => {
    const json = JSON.stringify(keyCheck(pair)) + '\n',
      temp = file + '.' + randomUUID() + '.tmp',
      handle = await open(temp, 'wx', 0o600)
    try {
      try {
        await handle.writeFile(json)
        await handle.sync()
      } finally {
        await handle.close()
      }
      // Publish a complete file without replacing credentials from another process.
      await link(temp, file)
    } finally {
      await unlink(temp)
    }
  }
