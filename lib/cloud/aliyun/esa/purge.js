import api from '../esaApi.js'

export const limit = 100,
  open = ([site, id, secret]) => {
    const call = api(id, secret)
    return (type, content) =>
      call(
        'PurgeCaches',
        [
          ['SiteId', site],
          ['Type', type],
          ['Content', JSON.stringify(content)]
        ],
        'POST'
      )
  },
  purge = (submit, urls) => submit('file', { Files: urls }),
  purgeAll = (submit) => submit('purgeall', { PurgeAll: true }),
  quota = (err) => err.code === 'QuotaExceeded'
