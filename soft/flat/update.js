#!/usr/bin/env bun
import { TARGET } from 'conf/flat.js'
import load from '../../tool/lib/site/load.js'
import update from '../lib/bun/update.js'
import config from './config.js'
import database from './database.js'

await update('flat', TARGET, async (init) => {
  const site_li = await config(await load())
  if (!site_li.length) throw Error('No flatten routes')
  return [await database(init), site_li]
})
