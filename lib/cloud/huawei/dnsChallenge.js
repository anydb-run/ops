import { huaweiDnsChallenge } from './dnsFetch.js'

export const CLOUD = 'huawei',
  SERVICE = 'dns'

// [cloud, service, account, credentials, factory]. The database owns the
// identities; the module only names the provider and the service.
export default (acct, email) => [
  CLOUD,
  SERVICE,
  email,
  acct,
  huaweiDnsChallenge
]
