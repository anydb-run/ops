import {
  CFG_CIDR_PREFIX,
  CFG_PORT,
  ET_IP,
  ET_NAME,
  ET_OS,
  ET_SSH,
  etMeshCidr,
  etTomlBuild
} from 'lib/net/easytier.js'
import $ from 'lib/zx.js'
import { etAssetByOs, etZipFetch } from './pkg.js'

const SYS_UNIT = `[Unit]
Description=EasyTier Mesh Daemon
Wants=network-online.target nss-lookup.target
After=network-online.target nss-lookup.target
StartLimitIntervalSec=0

[Service]
Type=simple
ExecStart=/usr/local/bin/easytier-core -c /etc/easytier/config.toml --console-log-level off --file-log-level off
Restart=always
RestartSec=3s
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
`,
  userUnitBuild = (mesh_cidr) => `[Unit]
Description=EasyTier Mesh Daemon (user)
Wants=network-online.target nss-lookup.target
After=network-online.target nss-lookup.target
StartLimitIntervalSec=0

[Service]
Type=simple
ExecStart=/usr/local/bin/easytier-core -c /etc/easytier/config.toml --console-log-level off --file-log-level off
ExecStartPost=-/bin/sh -c 'PATH=/run/current-system/sw/bin:/usr/sbin:/sbin:/usr/bin:/bin; if ip rule show 2>/dev/null | grep -q "from all unreachable"; then ip rule show | grep -q "to ${mesh_cidr} lookup main" || ip rule add to ${mesh_cidr} lookup main pref 9000; fi'
Restart=always
RestartSec=3s
LimitNOFILE=65536

[Install]
WantedBy=default.target
`,
  TMPFILES_CONF = `d /var/log/easytier 0750 root root 3d
e /var/log/easytier - - - 3d
`,
  linuxInstall = async (node, all_node_li, et_conf) => {
    const ssh_target = node[ET_SSH],
      os_kind = node[ET_OS],
      port = et_conf[CFG_PORT],
      quic_port = port + 2,
      mesh_cidr = etMeshCidr(node[ET_IP], et_conf[CFG_CIDR_PREFIX]),
      asset = etAssetByOs(os_kind),
      zip_path = await etZipFetch(os_kind),
      toml = etTomlBuild(node, all_node_li, et_conf),
      toml_b64 = Buffer.from(toml).toString('base64'),
      sys_unit_b64 = Buffer.from(SYS_UNIT).toString('base64'),
      user_unit_b64 = Buffer.from(userUnitBuild(mesh_cidr)).toString('base64'),
      tmpfiles_b64 = Buffer.from(TMPFILES_CONF).toString('base64')

    console.log('==> Uploading ' + asset + ' to ' + ssh_target + '...')
    await $`scp -o BatchMode=yes -o StrictHostKeyChecking=accept-new ${zip_path} ${ssh_target + ':/tmp/easytier.zip'}`

    const install_sh = [
        'set -euo pipefail',
        'if [ "$(id -u)" -eq 0 ]; then SUDO=""; else SUDO="sudo"; fi',
        'if ! command -v unzip >/dev/null 2>&1; then',
        '  if command -v apt-get >/dev/null 2>&1; then',
        '    $SUDO apt-get update -qq && $SUDO apt-get install -y -qq unzip python3 || true',
        '  fi',
        'fi',
        'rm -rf /tmp/et-extract && mkdir -p /tmp/et-extract',
        'if command -v unzip >/dev/null 2>&1; then',
        '  unzip -qo /tmp/easytier.zip -d /tmp/et-extract',
        'else',
        '  python3 -m zipfile -e /tmp/easytier.zip /tmp/et-extract',
        'fi',
        'CORE_BIN=$(find /tmp/et-extract -type f -name easytier-core | head -n 1)',
        'CLI_BIN=$(find /tmp/et-extract -type f -name easytier-cli | head -n 1)',
        'test -n "$CORE_BIN" && test -n "$CLI_BIN"',
        '$SUDO mkdir -p /usr/local/bin /etc/easytier',
        '$SUDO install -m 0755 "$CORE_BIN" /usr/local/bin/easytier-core',
        '$SUDO install -m 0755 "$CLI_BIN" /usr/local/bin/easytier-cli',
        'rm -rf /tmp/et-extract /tmp/easytier.zip',
        'tmp=$($SUDO mktemp /etc/easytier/.stage.XXXXXXXX)',
        'trap \'$SUDO rm -f -- "$tmp"\' EXIT',
        "printf '%s' " +
          toml_b64 +
          ' | base64 -d | $SUDO tee "$tmp" >/dev/null',
        '$SUDO /usr/local/bin/easytier-core --check-config -c "$tmp" >/dev/null 2>&1',
        '$SUDO chmod 600 "$tmp"',
        '$SUDO mv -f -- "$tmp" /etc/easytier/config.toml',
        'trap - EXIT',
        'if command -v ufw >/dev/null 2>&1 && $SUDO ufw status 2>/dev/null | grep -q "Status: active"; then',
        '  $SUDO ufw allow ' + port + '/tcp >/dev/null || true',
        '  $SUDO ufw allow ' + port + '/udp >/dev/null || true',
        '  $SUDO ufw allow ' + quic_port + '/udp >/dev/null || true',
        '  $SUDO ufw allow in on et0 >/dev/null || true',
        'elif command -v firewall-cmd >/dev/null 2>&1 && $SUDO firewall-cmd --state >/dev/null 2>&1; then',
        '  $SUDO firewall-cmd --permanent --add-port=' +
          port +
          '/tcp >/dev/null || true',
        '  $SUDO firewall-cmd --permanent --add-port=' +
          port +
          '/udp >/dev/null || true',
        '  $SUDO firewall-cmd --permanent --add-port=' +
          quic_port +
          '/udp >/dev/null || true',
        '  $SUDO firewall-cmd --permanent --zone=trusted --add-interface=et0 >/dev/null || true',
        '  $SUDO firewall-cmd --reload >/dev/null || true',
        'elif command -v iptables >/dev/null 2>&1 && $SUDO iptables -L nixos-fw >/dev/null 2>&1; then',
        '  for ipt in iptables ip6tables; do',
        '    if command -v "$ipt" >/dev/null 2>&1 && $SUDO "$ipt" -L nixos-fw >/dev/null 2>&1; then',
        '      $SUDO "$ipt" -C nixos-fw -i et0 -j nixos-fw-accept 2>/dev/null || $SUDO "$ipt" -I nixos-fw 1 -i et0 -j nixos-fw-accept',
        '      $SUDO "$ipt" -C nixos-fw -p tcp --dport ' +
          port +
          ' -j nixos-fw-accept 2>/dev/null || $SUDO "$ipt" -I nixos-fw 1 -p tcp --dport ' +
          port +
          ' -j nixos-fw-accept',
        '      $SUDO "$ipt" -C nixos-fw -p udp --dport ' +
          port +
          ' -j nixos-fw-accept 2>/dev/null || $SUDO "$ipt" -I nixos-fw 1 -p udp --dport ' +
          port +
          ' -j nixos-fw-accept',
        '      $SUDO "$ipt" -C nixos-fw -p udp --dport ' +
          quic_port +
          ' -j nixos-fw-accept 2>/dev/null || $SUDO "$ipt" -I nixos-fw 1 -p udp --dport ' +
          quic_port +
          ' -j nixos-fw-accept',
        '    fi',
        '  done',
        'fi',
        'if [ -w /etc/systemd/system ] || { [ -n "$SUDO" ] && [ ! -L /etc/systemd/system ]; }; then',
        '  $SUDO mkdir -p /var/log/easytier && $SUDO chmod 750 /var/log/easytier',
        '  if [ -d /etc/tmpfiles.d ] && [ ! -L /etc/tmpfiles.d ]; then',
        "    printf '%s' " +
          tmpfiles_b64 +
          ' | base64 -d | $SUDO tee /etc/tmpfiles.d/easytier.conf >/dev/null',
        '    $SUDO systemd-tmpfiles --create /etc/tmpfiles.d/easytier.conf >/dev/null 2>&1 || true',
        '  fi',
        "  printf '%s' " +
          sys_unit_b64 +
          ' | base64 -d | $SUDO tee /etc/systemd/system/easytier.service >/dev/null',
        '  $SUDO systemctl daemon-reload',
        '  $SUDO systemctl enable easytier',
        '  $SUDO systemctl restart easytier',
        '  sleep 2',
        '  $SUDO systemctl is-active easytier',
        'else',
        '  export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"',
        '  $SUDO loginctl enable-linger "$(id -un)" || true',
        '  mkdir -p "$HOME/.config/systemd/user" "$XDG_RUNTIME_DIR/easytier-log"',
        "  printf '%s' " +
          user_unit_b64 +
          ' | base64 -d > "$HOME/.config/systemd/user/easytier.service"',
        '  systemctl --user daemon-reload',
        '  systemctl --user enable easytier',
        '  systemctl --user restart easytier',
        '  sleep 2',
        '  systemctl --user is-active easytier',
        'fi'
      ].join('\n'),
      proc = $`ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new ${ssh_target} bash -s`
    proc.stdin.write(install_sh)
    proc.stdin.end()
    await proc
    console.log('==> EasyTier systemd service active on ' + node[ET_NAME])
  }

export default linuxInstall
