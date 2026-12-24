#!/usr/bin/env bun
import dist from './index.js'

const [host, root, flag] = process.argv.slice(2)
if (!host || !root || flag !== '--apply')
  throw Error('Usage: dist.js <site> <webc-root> --apply')

await dist(root, host)
