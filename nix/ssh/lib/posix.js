export const posixDirSh = () => [
    'mkdir -p "$HOME/.ssh"',
    'chmod 700 "$HOME/.ssh"'
  ],
  posixAuthKeySh = (pub_b64) => [
    "PUB_LINE=$(printf '%s' " + pub_b64 + " | base64 -d | tr -d '\\r\\n')",
    'touch "$HOME/.ssh/authorized_keys"',
    'chmod 600 "$HOME/.ssh/authorized_keys"',
    'if ! grep -qxF "$PUB_LINE" "$HOME/.ssh/authorized_keys"; then',
    '  printf \'%s\\n\' "$PUB_LINE" >> "$HOME/.ssh/authorized_keys"',
    'fi'
  ],
  posixKeyWriteSh = (key_b64, pub_b64) => [
    'if [ -f "$HOME/.ssh/id_ed25519" ] && [ ! -f "$HOME/.ssh/id_ed25519.bak" ]; then',
    '  cp -p "$HOME/.ssh/id_ed25519" "$HOME/.ssh/id_ed25519.bak"',
    'fi',
    "printf '%s' " + key_b64 + ' | base64 -d > "$HOME/.ssh/id_ed25519"',
    "printf '%s' " + pub_b64 + ' | base64 -d > "$HOME/.ssh/id_ed25519.pub"',
    'chmod 600 "$HOME/.ssh/id_ed25519"',
    'chmod 644 "$HOME/.ssh/id_ed25519.pub"'
  ],
  posixFileWriteSh = (path, content_b64, mode = '600') => [
    "printf '%s' " + content_b64 + ' | base64 -d > "' + path + '"',
    'chmod ' + mode + ' "' + path + '"'
  ],
  posixHostsWriteSh = (hosts_path, hosts_b64) => [
    'if [ "$(id -u)" -eq 0 ]; then',
    "  printf '%s' " + hosts_b64 + ' | base64 -d > ' + hosts_path,
    'else',
    "  printf '%s' " +
      hosts_b64 +
      ' | base64 -d | sudo -n tee ' +
      hosts_path +
      ' >/dev/null',
    'fi'
  ]
