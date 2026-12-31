import sha256Hex from 'lib/crypto/sha256Hex.js'
import build from 'lib/cdn/edge/redirect.js'
import until from 'lib/retry/until.js'

const DESC = 'Managed apex redirect',
  serviceCheck = async (call, apply) => {
    const read = call.bind(null, 'GetErService', [])
    let state = await read()
    if (apply && ['NotOpened', 'Creating'].includes(state.Status)) {
      if (state.Status === 'NotOpened') await call('OpenErService', [], 'POST')
      state = await until(
        read,
        (row) => row.Status === 'Running',
        'Edge service pending'
      )
    }
    if (state.Status !== 'Running' || state.PlanName !== 'er_freemode')
      throw new Error('Expected free edge plan')
  },
  production = async (form) => {
    const { Description: desc, Envs: env_li } = await form('GetRoutine')
    if (desc !== DESC) throw new Error('Unmanaged routine')
    const env = env_li.find((row) => row.Env === 'production'),
      version_li = env.CodeDeploy?.CodeVersions ?? []
    if (
      version_li.length > 1 ||
      (env.CanaryCodeVersion && env.CanaryCodeVersion !== env.CodeVersion)
    )
      throw new Error('Conflicting production rollout')
    return env.Publishing?.Status === 'running'
      ? null
      : version_li[0]?.CodeVersion || env.CodeVersion || ''
  },
  upload = async ({ Url: url, XOssSecurityToken: token, ...field }, code) => {
    const data = new FormData()
    if (!url.startsWith('https://')) throw new Error('Expected HTTPS upload')
    for (const [key, value] of Object.entries(field)) data.append(key, value)
    data.append('x-oss-security-token', token)
    data.append(
      'file',
      new Blob([code], { type: 'application/javascript' }),
      'index.js'
    )
    const res = await fetch(url, {
      method: 'POST',
      body: data,
      redirect: 'error',
      signal: AbortSignal.timeout(30000)
    })
    if (!res.ok) throw new Error('Edge upload failed ' + res.status)
  },
  commit = async (form, code, tag) => {
    const param_li = [['CodeDescription', tag]],
      { OssPostConfig: config } = await form(
        'GetRoutineStagingCodeUploadInfo',
        param_li
      )
    await upload(config, code)
    const { CodeVersion: version } = await form('CommitRoutineStagingCode', [
      ...param_li,
      ['DeployEnv', 'production']
    ])
    if (!version) throw new Error('Missing edge version')
    return version
  }

export const routineName = (domain) =>
    'redirect-' + domain.replaceAll('.', '-'),
  redirectCode = (domain, except_li) =>
    build(import.meta.dirname + '/edge/apex.js', 'esm', domain, except_li)

export default async (call, domain, apply, except_li = []) => {
  await serviceCheck(call, apply)
  const name = routineName(domain),
    form = (action, param_li = []) =>
      call(action, [['Name', name], ...param_li], 'FORM'),
    { Routines: row_li = [], TotalCount: count } = await call(
      'ListUserRoutines',
      [['SearchKeyWord', name]]
    )
  if (count !== row_li.length) throw new Error('Incomplete routine list')
  if (!row_li.some((row) => row.RoutineName === name)) {
    console.log('ESA create routine')
    if (!apply) return
    await form('CreateRoutine', [['Description', DESC]])
  }
  const read = production.bind(null, form),
    active = await until(
      read,
      (version) => version !== null,
      'Edge rollout pending'
    ),
    code = await redirectCode(domain, except_li),
    tag = 'ops-' + (await sha256Hex(code)).slice(0, 24),
    { CodeVersions: version_li = [], TotalCount: total } = await form(
      'ListRoutineCodeVersions',
      [
        ['PageNumber', 1],
        ['PageSize', 20]
      ]
    )
  if (total !== version_li.length)
    throw new Error('Incomplete edge version list')
  const match_li = version_li.filter(
    (row) => row.CodeDescription === tag && row.DeployEnv !== 'staging'
  )
  if (active && match_li.some((row) => row.CodeVersion === active)) return name
  console.log('ESA publish redirect')
  if (!apply) return name
  const saved = match_li.find((row) => row.Status === 'Available')?.CodeVersion
  if (!saved && match_li.length) throw new Error('Edge version unavailable')
  const target = saved || (await commit(form, code, tag))
  await form('PublishRoutineCodeVersion', [
    ['Env', 'production'],
    ['CodeVersion', target]
  ])
  await until(read, (version) => version === target, 'Edge rollout pending')
  return name
}
