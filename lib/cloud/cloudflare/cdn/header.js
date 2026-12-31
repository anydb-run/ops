import headerList from 'lib/cdn/header.js'
import { NATIVE_LI } from 'conf/site/_/header.js'
import EXTRA_LI from 'conf/cloud/cloudflare/cdn/header.js'

const skip = /^(?:cf-|x-cf-|server$|eh-cache-tag$|eh-cdn-cache-control$)/

export default () =>
  Object.fromEntries(
    headerList(NATIVE_LI, EXTRA_LI)
      .filter((name) => !skip.test(name))
      .map((name) => [name, { operation: 'remove' }])
  )
