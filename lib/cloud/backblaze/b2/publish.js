const CORS_MAX_AGE_SECONDS = 3600

export const corsEnsure = async (
    request,
    { bucketId, corsRules, revision }
  ) => {
    const corsRuleName = 'webcPublicRead',
      rule = {
        corsRuleName,
        allowedOrigins: ['*'],
        allowedOperations: ['b2_download_file_by_name', 's3_get', 's3_head'],
        allowedHeaders: ['*'],
        maxAgeSeconds: CORS_MAX_AGE_SECONDS
      }
    if (!corsRules.some((r) => r.corsRuleName === corsRuleName))
      await request('update_bucket', {
        bucketId,
        ifRevisionIs: revision,
        corsRules: [...corsRules, rule]
      })
  },
  uploadKey = async (request, { bucketId, bucketName }) => {
    const { applicationKeyId, applicationKey } = await request('create_key', {
      keyName: 'dist-' + bucketName.replaceAll('.', '-'),
      bucketIds: [bucketId],
      capabilities: ['listFiles', 'readFiles', 'writeFiles']
    })
    return [applicationKeyId, applicationKey]
  }
