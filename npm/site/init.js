#!/usr/bin/env bun
import open from './db.js'

const db = await open()
try {
  await db.file(import.meta.dirname + '/pg.sql')
  console.log('s3dist initialized')
} finally {
  await db.close()
}
