import { configLoad } from './load.js'

// Headers the bucket sends that visitors never need.
export const REMOVE_RESPONSE_HEADER_LI = [
    'server',
    'via',
    'x-powered-by',
    'x-amz-id-2',
    'x-amz-request-id',
    'x-amz-version-id',
    'x-amz-storage-class',
    'x-amz-server-side-encryption',
    'x-bz-server-side-encryption',
    'x-bz-info-src_last_modified_millis',
    'x-cloud-trace-context',
    'nel',
    'report-to',
    'x-bz-file-id',
    'x-bz-file-name',
    'x-bz-content-sha1',
    'x-bz-upload-timestamp'
  ],
  downloadBase = (storage, endpoint) => {
    const url = new URL(endpoint)
    if (
      storage.s3ApiUrl !== url.origin ||
      !/^https:\/\/f[0-9]+\.backblazeb2\.com$/.test(storage.downloadUrl)
    )
      throw new Error('B2 storage region mismatch')
    return storage.downloadUrl + '/file' + url.pathname
  }

// Only an explicit empty list authorizes creation. Never expose or change an existing bucket.
export const bucketEnsure = async (request, bucketName, days, apply) => {
  const read = async () => {
    const { buckets } = await request('list_buckets', { bucketName })
    if (
      !Array.isArray(buckets) ||
      buckets.length > 1 ||
      (buckets.length && buckets[0].bucketName !== bucketName)
    )
      throw Error('Unexpected B2 bucket response')
    return buckets[0]
  }
  let bucket = await read()
  if (!bucket && days != null) {
    console.log('B2 create public asset bucket')
    if (apply === false) return
    if (apply === true) {
      await request('create_bucket', {
        bucketName,
        bucketType: 'allPublic',
        lifecycleRules: [
          {
            fileNamePrefix: '',
            daysFromUploadingToHiding: null,
            daysFromHidingToDeleting: days
          }
        ]
      })
      bucket = await read()
    }
  }
  if (bucket?.bucketType !== 'allPublic')
    throw Error('Expected public bucket in configured account')
  if (days == null) return
  const rules = bucket.lifecycleRules
  if (
    rules?.length !== 1 ||
    rules[0].fileNamePrefix !== '' ||
    rules[0].daysFromHidingToDeleting !== days ||
    rules[0].daysFromUploadingToHiding != null
  )
    throw Error('Unexpected asset bucket history policy')
}

export default async ([file, endpoint, index, days], apply) => {
  const { default: acct } = await configLoad(file)
  const response = await fetch(
    'https://api.backblazeb2.com/b2api/v4/b2_authorize_account',
    {
      headers: {
        Authorization: 'Basic ' + btoa(acct[0] + ':' + acct[1])
      },
      redirect: 'error'
    }
  )
  if (!response.ok) throw new Error('B2 authorization failed')
  const {
      apiInfo: { storageApi: storage },
      authorizationToken,
      accountId
    } = await response.json(),
    base = downloadBase(storage, endpoint),
    bucketName = new URL(endpoint).pathname.slice(1)
  if (!/^https:\/\/api[\w-]*\.backblazeb2\.com$/.test(storage.apiUrl))
    throw new Error('Invalid B2 API host')
  const request = async (action, params) => {
    const res = await fetch(storage.apiUrl + '/b2api/v4/b2_' + action, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: authorizationToken,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ accountId, ...params })
    })
    if (!res.ok) throw Error('B2 ' + action + ' failed (' + res.status + ')')
    return res.json()
  }
  await bucketEnsure(request, bucketName, index === null ? days : null, apply)
  if (index === null) return [base, null]
  const home = await fetch(base + '/' + index, {
    method: 'HEAD',
    redirect: 'manual'
  })
  if (
    home.status !== 200 ||
    !home.headers.get('content-type')?.startsWith('text/html')
  )
    throw new Error('B2 homepage is not publicly available')
  return [base, index]
}
