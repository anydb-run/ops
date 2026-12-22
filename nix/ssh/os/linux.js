import {
  posixAuthKeySh,
  posixDirSh,
  posixFileWriteSh,
  posixHostsWriteSh,
  posixKeyWriteSh
} from '../lib/posix.js'

export const OS_HOSTS_PATH = '/etc/hosts',
  OS_HOSTS_SKIP = '',
  sshDirSh = posixDirSh,
  authKeySh = posixAuthKeySh,
  keyWriteSh = posixKeyWriteSh,
  fileWriteSh = posixFileWriteSh,
  hostsWriteSh = (hosts_b64) => posixHostsWriteSh(OS_HOSTS_PATH, hosts_b64)
