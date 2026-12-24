import api from './api.js'

const PERMISSION = 'Cache Purge',
  SCOPE = 'com.cloudflare.api.account.zone',
  validate = (token, resource, name) => {
    const { status, expires_on, policies } = token,
      [policy] = policies,
      { effect, permission_groups, resources } = policy
    if (
      token.name !== name ||
      status !== 'active' ||
      expires_on ||
      policies.length !== 1 ||
      effect !== 'allow' ||
      permission_groups.length !== 1 ||
      permission_groups[0].name !== PERMISSION ||
      Object.keys(resources).length !== 1 ||
      resources[resource] !== '*'
    )
      throw Error('Unexpected token policy')
  }

// Omit expires_on for a non-expiring token. Roll back only a failed new provisioning.
export default async (auth, account, zone, name, token, save) => {
  const path = '/accounts/' + account + '/tokens',
    resource = SCOPE + '.' + zone,
    // A token name can be reused. Verify the credential before reading its grant.
    tokenCheck = async (value, expected) => {
      const { id, status } = await api(value, path + '/verify')
      if (!id || status !== 'active') throw Error('Inactive purge token')
      if (expected !== undefined && id !== expected)
        throw Error('Unexpected token identity')
      const grant = await api(auth, path + '/' + encodeURIComponent(id))
      if (grant.id !== id) throw Error('Unexpected token identity')
      validate(grant, resource, name)
      return value
    }
  if (token) return tokenCheck(token)
  if (!save) throw Error('Missing purge token')
  const found_li = (
    await api(auth, path + '?name=' + encodeURIComponent(name))
  ).filter((row) => row.name === name)
  if (found_li.length) throw Error('Cache token already exists')
  const group_li = await api(auth, path + '/permission_groups'),
    permission = group_li.find(
      ({ name, scopes }) => name === PERMISSION && scopes.includes(SCOPE)
    )
  if (!permission) throw Error('Missing purge permission')
  const { id, value } = await api(auth, path, 'POST', {
    name,
    policies: [
      {
        effect: 'allow',
        permission_groups: [{ id: permission.id }],
        resources: { [resource]: '*' }
      }
    ]
  })
  try {
    if (!id || !value) throw Error('No token received')
    await tokenCheck(value, id)
    await save(value)
    return value
  } catch (err) {
    if (id) await api(auth, path + '/' + encodeURIComponent(id), 'DELETE')
    throw err
  }
}
