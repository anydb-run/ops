import { B2_HISTORY_DAYS } from 'conf/site/_/base.js'
import { bucketEnsure, storageOpen } from 'lib/cloud/backblaze/b2/bucket.js'

export default async (source, apply) => {
  const [, , index] = source,
    [request, bucketName, base] = await storageOpen(source)
  await bucketEnsure(request, bucketName, B2_HISTORY_DAYS, apply)
  if (index === null) return [base, null]
  const home = await fetch(base + '/' + index, {
    method: 'HEAD',
    redirect: 'manual',
    signal: AbortSignal.timeout(15000)
  })
  if (
    home.status !== 200 ||
    !home.headers.get('content-type')?.startsWith('text/html')
  )
    throw new Error('B2 homepage is not publicly available')
  return [base, index]
}
