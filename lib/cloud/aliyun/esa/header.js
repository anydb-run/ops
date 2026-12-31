import headerList from 'lib/cdn/header.js'
import { S3_LI } from 'conf/site/_/header.js'
import EXTRA_LI from 'conf/cloud/aliyun/esa/header.js'

const skip = /^(?:ali-swift|ali-esa-inner|x-swift|x-site)/

export default () =>
  headerList(S3_LI, EXTRA_LI)
    .filter((name) => !skip.test(name))
    .map((Name) => ({ Name, Operation: 'del' }))
