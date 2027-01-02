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
import { etAssetByOs, etZipFetch, meshCidrCheck } from './pkg.js'

const winInstall = async (node, all_node_li, et_conf) => {
  const ssh_target = node[ET_SSH],
    os_kind = node[ET_OS],
    port = et_conf[CFG_PORT],
    quic_port = port + 2,
    mesh_cidr = meshCidrCheck(
      etMeshCidr(node[ET_IP], et_conf[CFG_CIDR_PREFIX])
    ),
    toml = etTomlBuild(node, all_node_li, et_conf),
    toml_b64 = Buffer.from(toml).toString('base64'),
    asset = etAssetByOs(os_kind),
    zip_path = await etZipFetch(os_kind)

  console.log('==> Uploading ' + asset + ' to ' + ssh_target + '...')
  const mktemp_proc = $`ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new ${ssh_target} bash -s`
  mktemp_proc.stdin.write('set -euo pipefail\nmktemp -d .easytier.XXXXXXXXXX\n')
  mktemp_proc.stdin.end()
  const remote_dir = (await mktemp_proc).stdout.trim()
  if (!/^\.easytier\.[A-Za-z0-9]+$/.test(remote_dir)) {
    throw new Error('Unexpected remote temp dir: ' + remote_dir)
  }

  try {
    await $`scp -o BatchMode=yes -o StrictHostKeyChecking=accept-new ${zip_path} ${ssh_target + ':' + remote_dir + '/easytier.zip'}`

    const install_sh = [
        'set -euo pipefail',
        'ET_TMP_DIR=' + remote_dir,
        'ET_EXT_DIR="$ET_TMP_DIR/extract"',
        'ZIP_MSYS="$ET_TMP_DIR/easytier.zip"',
        'stage_tmp=""',
        'cleanup() {',
        '  if [ -n "$stage_tmp" ]; then rm -f -- "$stage_tmp"; fi',
        '  rm -rf -- "$ET_TMP_DIR"',
        '}',
        'trap cleanup EXIT',
        "WIN_DIR='C:\\Program Files\\easytier'",
        "MSYS_DIR='/c/Program Files/easytier'",
        'mkdir -p "$MSYS_DIR" "$MSYS_DIR/logs" "$ET_EXT_DIR"',
        'if [ -f "$MSYS_DIR/easytier-cli.exe" ]; then',
        '  "$MSYS_DIR/easytier-cli.exe" service stop 2>/dev/null || true',
        '  "$MSYS_DIR/easytier-cli.exe" service uninstall 2>/dev/null || true',
        'fi',
        'sc.exe stop EasyTier >/dev/null 2>&1 || true',
        'taskkill.exe //F //IM easytier-core.exe >/dev/null 2>&1 || true',
        'sleep 1',
        'if command -v unzip >/dev/null 2>&1; then',
        '  unzip -qo "$ZIP_MSYS" -d "$ET_EXT_DIR"',
        '  find "$ET_EXT_DIR" -type f \\( -iname "*.exe" -o -iname "*.dll" \\) -exec cp -f {} "$MSYS_DIR/" \\;',
        'else',
        '  WIN_ZIP=$(cygpath -w "$ZIP_MSYS")',
        '  WIN_EXT=$(cygpath -w "$ET_EXT_DIR")',
        "  powershell.exe -NoProfile -NonInteractive -Command \"try { Expand-Archive -Force -LiteralPath '$WIN_ZIP' -DestinationPath '$WIN_EXT'; Get-ChildItem -LiteralPath '$WIN_EXT' -Recurse -File | Where-Object { \\$_.Extension -in '.exe','.dll' } | Copy-Item -Force -Destination '$WIN_DIR' } finally { Remove-Item -Recurse -Force -ErrorAction SilentlyContinue -LiteralPath '$WIN_EXT' }\"",
        'fi',
        'rm -rf -- "$ET_EXT_DIR" "$ZIP_MSYS"',
        // Restrict the empty file before writing the network credentials.
        'stage_tmp=$(mktemp "$MSYS_DIR/.stage.XXXXXXXX")',
        'native=$(cygpath -w "$stage_tmp")',
        'MSYS2_ARG_CONV_EXCL="*" icacls.exe "$native" /inheritance:r /grant:r "*S-1-5-18:F" "*S-1-5-32-544:F" >/dev/null',
        "printf '%s' " + toml_b64 + ' | base64 -d > "$stage_tmp"',
        '"$MSYS_DIR/easytier-core.exe" --check-config -c "$native" >/dev/null 2>&1',
        'mv -f -- "$stage_tmp" "$MSYS_DIR/config.toml"',
        'stage_tmp=""',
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
  } catch (err) {
    const cleanup_proc =
      $`ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new ${ssh_target} bash -s`
        .quiet()
        .nothrow()
    cleanup_proc.stdin.write('rm -rf -- "' + remote_dir + '"\n')
    cleanup_proc.stdin.end()
    await cleanup_proc
    throw err
  }
  console.log('==> EasyTier Windows service active on ' + node[ET_NAME])
}

export default winInstall
