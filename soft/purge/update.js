#!/usr/bin/env bun
import { TARGET } from 'conf/s3dist/purge.js'
import update from '../lib/bun/update.js'
import config from './config.js'
import database from './database.js'

await update('purge', TARGET, async (init) => {
  const site_li = await config()
  if (!site_li.length) throw Error('No purge sites')
  return [await database(init), site_li]
})
