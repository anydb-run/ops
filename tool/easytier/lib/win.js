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

const winInstall = async (node, all_node_li, et_conf) => {
  const ssh_target = node[ET_SSH],
    os_kind = node[ET_OS],
    port = et_conf[CFG_PORT],
    quic_port = port + 2,
    mesh_cidr = etMeshCidr(node[ET_IP], et_conf[CFG_CIDR_PREFIX]),
    asset = etAssetByOs(os_kind),
    zip_path = await etZipFetch(os_kind),
    toml = etTomlBuild(node, all_node_li, et_conf),
    toml_b64 = Buffer.from(toml).toString('base64')

  console.log('==> Uploading ' + asset + ' to ' + ssh_target + '...')
  await $`ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new ${ssh_target} 'mkdir -p /c/tmp'`
  await $`scp -o BatchMode=yes -o StrictHostKeyChecking=accept-new ${zip_path} ${ssh_target + ':/tmp/easytier.zip'}`

  const install_sh = [
      'set -euo pipefail',
      "WIN_DIR='C:\\Program Files\\easytier'",
      "MSYS_DIR='/c/Program Files/easytier'",
      'mkdir -p "$MSYS_DIR" "$MSYS_DIR/logs"',
      'if [ -f "$MSYS_DIR/easytier-cli.exe" ]; then',
      '  "$MSYS_DIR/easytier-cli.exe" service stop 2>/dev/null || true',
      '  "$MSYS_DIR/easytier-cli.exe" service uninstall 2>/dev/null || true',
      'fi',
      'sc.exe stop EasyTier >/dev/null 2>&1 || true',
      'taskkill.exe //F //IM easytier-core.exe >/dev/null 2>&1 || true',
      'sleep 1',
      'rm -rf /tmp/et-extract && mkdir -p /tmp/et-extract',
      'if [ -f /c/tmp/easytier.zip ]; then ZIP_MSYS=/c/tmp/easytier.zip; else ZIP_MSYS=/tmp/easytier.zip; fi',
      'if command -v unzip >/dev/null 2>&1; then',
      '  unzip -qo "$ZIP_MSYS" -d /tmp/et-extract',
      'else',
      '  WIN_ZIP=$(cygpath -w "$ZIP_MSYS")',
      '  WIN_EXT=$(cygpath -w /tmp/et-extract)',
      "  powershell.exe -NoProfile -NonInteractive -Command \"Expand-Archive -Force -LiteralPath '$WIN_ZIP' -DestinationPath '$WIN_EXT'\"",
      'fi',
      'find /tmp/et-extract -type f \\( -iname "*.exe" -o -iname "*.dll" \\) -exec cp -f {} "$MSYS_DIR/" \\;',
      'rm -rf /tmp/et-extract "$ZIP_MSYS"',
      // Restrict the empty file before writing the network credentials.
      'tmp=$(mktemp "$MSYS_DIR/.stage.XXXXXXXX")',
      'trap \'rm -f -- "$tmp"\' EXIT',
      'native=$(cygpath -w "$tmp")',
      'MSYS2_ARG_CONV_EXCL="*" icacls.exe "$native" /inheritance:r /grant:r "*S-1-5-18:F" "*S-1-5-32-544:F" >/dev/null',
      "printf '%s' " + toml_b64 + ' | base64 -d > "$tmp"',
      '"$MSYS_DIR/easytier-core.exe" --check-config -c "$native" >/dev/null 2>&1',
      'mv -f -- "$tmp" "$MSYS_DIR/config.toml"',
      'trap - EXIT',
      'netsh.exe advfirewall firewall delete rule name="EasyTier-TCP-' +
        port +
        '" >/dev/null 2>&1 || true',
      'netsh.exe advfirewall firewall delete rule name="EasyTier-UDP-' +
        port +
        '" >/dev/null 2>&1 || true',
      'netsh.exe advfirewall firewall delete rule name="EasyTier-QUIC-' +
        quic_port +
        '" >/dev/null 2>&1 || true',
      'netsh.exe advfirewall firewall delete rule name="OpenSSH-Server-EasyTier" >/dev/null 2>&1 || true',
      'netsh.exe advfirewall firewall add rule name="EasyTier-TCP-' +
        port +
        '" dir=in action=allow protocol=TCP localport=' +
        port +
        ' profile=any >/dev/null',
      'netsh.exe advfirewall firewall add rule name="EasyTier-UDP-' +
        port +
        '" dir=in action=allow protocol=UDP localport=' +
        port +
        ' profile=any >/dev/null',
      'netsh.exe advfirewall firewall add rule name="EasyTier-QUIC-' +
        quic_port +
        '" dir=in action=allow protocol=UDP localport=' +
        quic_port +
        ' profile=any >/dev/null',
      'netsh.exe advfirewall firewall add rule name="OpenSSH-Server-EasyTier" dir=in action=allow protocol=TCP localport=22 remoteip=' +
        mesh_cidr +
        ' profile=any >/dev/null',
      '"$MSYS_DIR/easytier-cli.exe" service install --core-path "$WIN_DIR\\easytier-core.exe" --service-work-dir "$WIN_DIR" --core-args -c "$WIN_DIR\\config.toml" --console-log-level off --file-log-level off',
      'sc.exe failure EasyTier reset= 86400 actions= restart/3000/restart/5000/restart/10000 >/dev/null || true',
      'sc.exe failureflag EasyTier 1 >/dev/null || true',
      'MSYS2_ARG_CONV_EXCL="*" schtasks.exe /Create /F /SC DAILY /TN EasyTierLogClean /RU SYSTEM /TR "powershell.exe -NoProfile -NonInteractive -Command \\"Get-ChildItem \'C:\\Program Files\\easytier\\logs\' -File -ErrorAction SilentlyContinue | Where-Object { \\$_.LastWriteTime -lt (Get-Date).AddDays(-3) } | Remove-Item -Force\\"" >/dev/null || true',
      '"$MSYS_DIR/easytier-cli.exe" service start',
      'sleep 3',
      '"$MSYS_DIR/easytier-cli.exe" service status'
    ].join('\n'),
    proc = $`ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new ${ssh_target} bash -s`
  proc.stdin.write(install_sh)
  proc.stdin.end()
  await proc
  console.log('==> EasyTier Windows service active on ' + node[ET_NAME])
}

export default winInstall
