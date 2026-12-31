import cfReq from 'lib/cloud/cloudflare/api.js'

const HD_NAME = 1,
  cfHyperdriveLi = async (token, account_id) => {
    const res = await cfReq(
      token,
      '/accounts/' + account_id + '/hyperdrive/configs'
    )
    return res.map((item) => [item.id, item.name])
  }

export const HD_ID = 0,
  HD_CREATED = 1,
  cfHyperdriveEnsure = async (token, account_id, name, origin, caching) => {
    const base_path = '/accounts/' + account_id + '/hyperdrive/configs',
      payload = caching ? { name, origin, caching } : { name, origin },
      hd_li = await cfHyperdriveLi(token, account_id),
      found = hd_li.find((item) => item[HD_NAME] === name)
    if (found) {
      const hd_id = found[HD_ID]
      await cfReq(token, base_path + '/' + hd_id, 'PATCH', payload)
      return [hd_id, false]
    }
    const created = await cfReq(token, base_path, 'POST', payload)
    return [created.id, true]
  }
