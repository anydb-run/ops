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

export default async ([file, endpoint, index, days]) => {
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
  const res = await fetch(storage.apiUrl + '/b2api/v4/b2_list_buckets', {
    method: 'POST',
    redirect: 'error',
    headers: {
      Authorization: authorizationToken,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ accountId, bucketName })
  })
  if (!res.ok) throw new Error('Cannot verify B2 bucket')
  const { buckets } = await res.json()
  if (
    buckets?.length !== 1 ||
    buckets[0].bucketName !== bucketName ||
    buckets[0].bucketType !== 'allPublic'
  )
    throw new Error('Expected public bucket in configured account')
  if (index === null) {
    const rules = buckets[0].lifecycleRules
    if (
      rules?.length !== 1 ||
      rules[0].fileNamePrefix !== '' ||
      rules[0].daysFromHidingToDeleting !== days ||
      rules[0].daysFromUploadingToHiding != null
    )
      throw Error('Unexpected asset bucket history policy')
    return [base, null]
  }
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
