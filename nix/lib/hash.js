import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

export const sha256Hex = (data) =>
    createHash('sha256').update(data).digest('hex'),
  sha256Sri = (data) =>
    'sha256-' + createHash('sha256').update(data).digest('base64'),
  sha256File = async (file_path) => sha256Hex(await readFile(file_path))
