import tencent from '../api.js'

export const limit = 100,
  open = ([ZoneId, id, secret]) => {
    const client = tencent(id, secret)
    return (Type, Targets) => client.CreatePurgeTask({ ZoneId, Type, Targets })
  },
  purge = (submit, urls) => submit('purge_url', urls),
  purgeAll = (submit) => submit('purge_all'),
  quota = (err) => err.code === 'LimitExceeded.DailyQuota'
