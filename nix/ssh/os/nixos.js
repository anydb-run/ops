import {
  posixAuthKeySh,
  posixDirSh,
  posixFileWriteSh,
  posixKeyWriteSh
} from '../lib/posix.js'

export const OS_HOSTS_PATH = '',
  OS_HOSTS_SKIP = 'readonly(NixOS)',
  sshDirSh = posixDirSh,
  authKeySh = (pub_b64) => [
    'WHO=$(whoami)',
    "PUB_LINE=$(printf '%s' " + pub_b64 + " | base64 -d | tr -d '\\r\\n')",
    'SYS_AK="/etc/ssh/authorized_keys.d/$WHO"',
    'if [ ! -f "$SYS_AK" ] || ! grep -qxF "$PUB_LINE" "$SYS_AK"; then',
    ...posixAuthKeySh(pub_b64).map((line) => '  ' + line),
    'fi'
  ],
  keyWriteSh = posixKeyWriteSh,
  fileWriteSh = posixFileWriteSh,
  hostsWriteSh = () => []
