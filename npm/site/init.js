#!/usr/bin/env bun
import open from './db.js'

await using scope = new AsyncDisposableStack()
const db = await open(scope)
await db.file(import.meta.dirname + '/pg.sql')
console.log('s3dist initialized')
