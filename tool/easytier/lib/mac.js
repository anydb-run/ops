import write from '@3-/write'
import { sleep } from 'bun'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ET_NAME, ET_OS_MAC_ARM64, etTomlBuild } from 'lib/net/easytier.js'
import $ from 'lib/zx.js'
import { ET_VER, etZipFetch } from './pkg.js'

const MAC_BIN_DIR = '/opt/homebrew/bin',
  MAC_CONF_PATH = '/opt/homebrew/etc/easytier/config.toml',
  MAC_PLIST_PATH = '/Library/LaunchDaemons/com.easytier.core.plist',
  MAC_NEWSYSLOG_PATH = '/etc/newsyslog.d/easytier.conf',
  MAC_NEWSYSLOG = '/var/log/easytier/*.log 640 3 5120 * GJN\n',
  MAC_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.easytier.core</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/easytier-core</string>
    <string>-c</string>
    <string>/opt/homebrew/etc/easytier/config.toml</string>
    <string>--console-log-level</string>
    <string>off</string>
    <string>--file-log-level</string>
    <string>off</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>/dev/null</string>
  <key>StandardErrorPath</key>
  <string>/dev/null</string>
</dict>
</plist>
`,
  verMatch = async (bin_path) => {
    if (!existsSync(bin_path)) return false
    const res = await $`${bin_path} --version`.quiet().nothrow()
    return res.exitCode === 0 && res.stdout.includes(ET_VER)
  },
  macInstall = async (node, all_node_li, et_conf, stage_only = false) => {
    const core_bin = join(MAC_BIN_DIR, 'easytier-core'),
      cli_bin = join(MAC_BIN_DIR, 'easytier-cli')
    if (!(await verMatch(core_bin))) {
      if (stage_only)
        throw new Error('Install the pinned EasyTier version first')
      const zip_path = await etZipFetch(ET_OS_MAC_ARM64),
        ext_dir = await mkdtemp(join(tmpdir(), 'easytier-mac-'))
      try {
        await $`unzip -qo ${zip_path} -d ${ext_dir}`
        const sub_dir = join(ext_dir, 'easytier-macos-aarch64')
        await $`install -m 0755 ${join(sub_dir, 'easytier-core')} ${core_bin}`
        await $`install -m 0755 ${join(sub_dir, 'easytier-cli')} ${cli_bin}`
      } finally {
        await rm(ext_dir, { recursive: true, force: true })
      }
    } else {
      console.log('==> Local easytier-core already at v' + ET_VER)
    }

    // Keep network credentials out of the shared download cache.
    const dir = await mkdtemp(join(tmpdir(), 'easytier-'))
    try {
      const toml_tmp = join(dir, 'config.toml'),
        plist_tmp = join(dir, 'com.easytier.core.plist'),
        newsyslog_tmp = join(dir, 'easytier.conf')
      write(toml_tmp, etTomlBuild(node, all_node_li, et_conf))
      write(plist_tmp, MAC_PLIST)
      write(newsyslog_tmp, MAC_NEWSYSLOG)
      const check =
        await $`${core_bin} --check-config -c ${toml_tmp} --console-log-level off --file-log-level off`
          .quiet()
          .nothrow()
      if (check.exitCode !== 0)
        throw new Error('Invalid EasyTier configuration')
      await $`sudo mkdir -p /opt/homebrew/etc/easytier`
      await $`sudo install -d -m 0750 -o root -g wheel /var/log/easytier`
      await $`sudo install -m 0600 -o root -g wheel ${toml_tmp} ${MAC_CONF_PATH}`
      await $`sudo install -m 0644 -o root -g wheel ${plist_tmp} ${MAC_PLIST_PATH}`
      await $`sudo install -m 0644 -o root -g wheel ${newsyslog_tmp} ${MAC_NEWSYSLOG_PATH}`
      await $`sudo rm -f /var/log/easytier-core.log /var/log/easytier-core-error.log`
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
    if (stage_only) {
      console.log('==> Local configuration staged without restarting EasyTier')
      return
    }
    await $`sudo launchctl bootout system/com.easytier.core`.quiet().nothrow()
    await sleep(1500)
    await $`sudo launchctl bootstrap system ${MAC_PLIST_PATH}`
    console.log(
      '==> Local macOS EasyTier LaunchDaemon started for ' + node[ET_NAME]
    )
  }

export default macInstall
