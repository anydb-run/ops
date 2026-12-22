export const OS_HOSTS_PATH = '/c/Windows/System32/drivers/etc/hosts',
  OS_HOSTS_SKIP = '',
  sshDirSh = () => ['mkdir -p "$HOME/.ssh"'],
  authKeySh = (pub_b64) => [
    "PUB_LINE=$(printf '%s' " + pub_b64 + " | base64 -d | tr -d '\\r\\n')",
    'if [ -f /c/ProgramData/ssh/administrators_authorized_keys ]; then',
    '  if ! tr -d \'\\r\' < /c/ProgramData/ssh/administrators_authorized_keys | grep -qxF "$PUB_LINE"; then',
    '    printf \'\\n%s\\n\' "$PUB_LINE" >> /c/ProgramData/ssh/administrators_authorized_keys',
    '  fi',
    'fi',
    'touch "$HOME/.ssh/authorized_keys"',
    'if ! tr -d \'\\r\' < "$HOME/.ssh/authorized_keys" | grep -qxF "$PUB_LINE"; then',
    '  printf \'%s\\n\' "$PUB_LINE" >> "$HOME/.ssh/authorized_keys"',
    'fi'
  ],
  keyWriteSh = (key_b64, pub_b64) => [
    'WHO=$(whoami)',
    'if [ -f "$HOME/.ssh/id_ed25519" ] && [ ! -f "$HOME/.ssh/id_ed25519.bak" ]; then',
    '  cp -p "$HOME/.ssh/id_ed25519" "$HOME/.ssh/id_ed25519.bak"',
    'fi',
    "printf '%s' " + key_b64 + ' | base64 -d > "$HOME/.ssh/id_ed25519"',
    "printf '%s' " + pub_b64 + ' | base64 -d > "$HOME/.ssh/id_ed25519.pub"',
    'WIN_KEY=$(cygpath -w "$HOME/.ssh/id_ed25519")',
    'icacls.exe "$WIN_KEY" /inheritance:r /grant:r "*S-1-5-18:(F)" /grant:r "*S-1-5-32-544:(F)" /grant:r "$WHO:(F)" >/dev/null'
  ],
  fileWriteSh = (path, content_b64) => [
    "printf '%s' " + content_b64 + ' | base64 -d > "' + path + '"'
  ],
  hostsWriteSh = (hosts_b64) => [
    "printf '%s' " + hosts_b64 + ' | base64 -d > ' + OS_HOSTS_PATH
  ]
