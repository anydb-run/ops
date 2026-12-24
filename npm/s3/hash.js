import { createHash } from 'node:crypto'

// Keep the wire representation independent of S3's request signature.
export const hashStart = (mime) =>
    createHash('sha3-256').update(mime).update('\0'),
  hashEnd = (hash) => hash.digest('base64')
