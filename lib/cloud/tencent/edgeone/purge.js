import tencent from '../api.js'

export const limit = 100,
  open = ([ZoneId, id, secret]) => {
    const client = tencent(id, secret)
    return async (Type, Targets, Method) => {
      const { JobId, FailedList } = await client.CreatePurgeTask({
        ZoneId,
        Type,
        Targets,
        Method
      })
      if (!JobId || FailedList?.length)
        throw Object.assign(Error('Incomplete EdgeOne purge'), {
          code: 'IncompletePurge'
        })
    }
  },
  quota = (err) => err.code === 'LimitExceeded.DailyQuota',
  purge = (submit, urls) => submit('purge_url', urls),
  purgeAll = async (submit, hosts) => {
    try {
      await submit('purge_all', undefined, 'delete')
      return 'purge_all'
    } catch (err) {
      // Host and zone purges have independent daily budgets.
      if (!quota(err) || !hosts?.length) throw err
      await submit('purge_host', hosts, 'delete')
      return 'purge_host'
    }
  }
