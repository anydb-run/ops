#!/usr/bin/env bun
import service from '../lib/bun/service.js'
import flatTick from './cron.js'
import siteCheck from './check.js'

await service('Flat sync', siteCheck, flatTick.bind(null, performance.now()))
