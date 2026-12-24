import api from 'lib/cloud/cloudflare/api.js'

export const limit = 30,
  open =
    ([zone, token]) =>
    (body) =>
      api(token, '/zones/' + zone + '/purge_cache', 'POST', body),
  purge = (submit, files) => submit({ files }),
  purgeAll = (submit) => submit({ purge_everything: true }),
  quota = (err) => err.status === 429
