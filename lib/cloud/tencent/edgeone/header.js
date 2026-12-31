import headerList from 'lib/cdn/header.js'
import { S3_LI } from 'conf/site/_/header.js'
import EXTRA_LI from 'conf/cloud/tencent/edgeone/header.js'

const skip =
  /^(?:eo-inner-|eo-debug-|eo-cache-status$|eo-log-uuid$|date$|cdn-loop$|age$|xx-script-)/

export default (asset) => {
  const action_li = headerList(S3_LI, EXTRA_LI)
    .filter((name) => /^[a-z0-9-]{1,100}$/.test(name) && !skip.test(name))
    .map((Name) => ({ Name, Action: 'del' }))
  if (asset)
    action_li.push({
      Action: 'set',
      Name: 'Access-Control-Allow-Origin',
      Value: '*'
    })
  if (action_li.length > 30)
    throw Error('EdgeOne response header limit exceeded')
  return {
    Name: 'ModifyResponseHeader',
    ModifyResponseHeaderParameters: { HeaderActions: action_li }
  }
}
