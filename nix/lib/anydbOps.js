import { open } from 'node:fs/promises'
import {
  ARCH_ARM64,
  ARCH_X64,
  HOST_ARCH,
  HOST_IPV4,
  HOST_IPV6,
  HOST_NAME,
  HOST_PORT
} from 'lib/host/flat.js'
import mapLimit from 'lib/async/mapLimit.js'
import { hostMeshIp } from './host.js'
import { scpPut, sshBash } from './ssh.js'

const ELF_MACHINE_X64 = 62,
  ELF_MACHINE_ARM64 = 183,
  ARCH_LABEL = new Map([
    [ARCH_X64, 'x86_64'],
    [ARCH_ARM64, 'aarch64']
  ]),
  UNIT_DEFAULT = 'anydbd',
  jumpFor = (ip, jump) => {
    if (!jump) return ''
    const host = jump.includes('@') ? jump.split('@').at(-1) : jump
    return host === ip ? '' : jump
  },
  shellQuote = (val) => "'" + String(val).replaceAll("'", "'\\''") + "'",
  validUnit = (unit) => {
    const name = String(unit || UNIT_DEFAULT).replace(/\.service$/, '')
    if (!/^[a-zA-Z0-9_@.-]+$/.test(name)) {
      throw new Error('Invalid systemd unit name: ' + name)
    }
    return name
  },
  validSizeSpec = (size) => {
    if (typeof size !== 'string' || !/^[+]?[1-9]\d*[GM]$/.test(size)) {
      throw new Error('Invalid LVM size spec: ' + String(size))
    }
    return size
  },
  sizeToBytes = (spec) => {
    const clean = spec.replace(/^\+/, ''),
      unit = clean.at(-1),
      num = Number(clean.slice(0, -1))
    return num * (unit === 'G' ? 1073741824 : 1048576)
  },
  waitActiveScript = (unit, health_url) => {
    const lines = [
      'for i in $(seq 1 30); do',
      '  if systemctl is-active --quiet ' + shellQuote(unit) + '; then',
      '    break',
      '  fi',
      '  sleep 1',
      'done',
      'systemctl is-active --quiet ' + shellQuote(unit)
    ]
    if (health_url) {
      lines.push(
        'if command -v curl >/dev/null 2>&1; then',
        '  curl -fsS --max-time 3 ' + shellQuote(health_url) + ' >/dev/null',
        'fi'
      )
    }
    return lines.join('\n')
  },
  reloadUnitScript = (unit, health_url, allow_start) => {
    const q = shellQuote(unit),
      reload_cmd = [
        'if ! systemctl reload ' + q + ' 2>/dev/null; then',
        '  systemctl restart ' + q,
        'fi'
      ]
    return [
      ...(allow_start
        ? [
            'if systemctl is-active --quiet ' + q + '; then',
            ...reload_cmd.map((line) => '  ' + line),
            'else',
            '  systemctl start ' + q,
            'fi'
          ]
        : reload_cmd),
      waitActiveScript(unit, health_url)
    ]
  },
  elfArchOfFile = async (file_path) => {
    const fh = await open(file_path, 'r')
    try {
      const buf = Buffer.alloc(20)
      const { bytesRead } = await fh.read(buf, 0, 20, 0)
      if (bytesRead < 20) throw new Error('ELF header too short: ' + file_path)
      return elfArchRead(buf)
    } finally {
      await fh.close()
    }
  }

export const sshHostIp = (host, use_mesh = false, mesh_lookup = hostMeshIp) =>
    (use_mesh && mesh_lookup(host[HOST_NAME])) ||
    host[HOST_IPV4] ||
    host[HOST_IPV6],
  elfArchRead = (buf) => {
    if (
      !buf ||
      buf.length < 20 ||
      buf[0] !== 0x7f ||
      buf[1] !== 0x45 ||
      buf[2] !== 0x4c ||
      buf[3] !== 0x46
    ) {
      throw new Error('Binary is not a valid ELF executable')
    }
    const le = buf[5] === 1
    const machine = le ? buf.readUInt16LE(18) : buf.readUInt16BE(18)
    if (machine === ELF_MACHINE_X64) return ARCH_X64
    if (machine === ELF_MACHINE_ARM64) return ARCH_ARM64
    throw new Error('Unsupported ELF e_machine=' + machine)
  },
  elfArchCheck = (bin_arch, host) => {
    const want = host[HOST_ARCH]
    if (bin_arch !== want) {
      throw new Error(
        'ELF arch mismatch for ' +
          host[HOST_NAME] +
          ': binary=' +
          (ARCH_LABEL.get(bin_arch) || String(bin_arch)) +
          ', host=' +
          (ARCH_LABEL.get(want) || String(want))
      )
    }
  },
  anydbPush = async (host_li, bin_path, opts = {}) => {
    const unit = validUnit(opts.unit || opts.binName),
      bin_name = validUnit(opts.binName || unit),
      remote_bin = '/opt/bin/' + bin_name,
      no_reload = opts.noReload === true,
      health_url = opts.healthUrl || '',
      bin_arch = await elfArchOfFile(bin_path)

    for (const host of host_li) elfArchCheck(bin_arch, host)

    for (const host of host_li) {
      const name = host[HOST_NAME],
        ip = sshHostIp(host, opts.mesh),
        jump = jumpFor(ip, opts.jump || ''),
        port = host[HOST_PORT],
        remote_new = remote_bin + '.new'
      console.log('==> Uploading ' + bin_name + ' to ' + name + '...')
      await scpPut(bin_path, ip, remote_new, port, jump)
      const swap_sh = [
        'set -euo pipefail',
        'chmod 0755 ' + shellQuote(remote_new),
        'if [ -f ' +
          shellQuote(remote_bin) +
          ' ]; then cp -pf ' +
          shellQuote(remote_bin) +
          ' ' +
          shellQuote(remote_bin + '.prev') +
          '; fi',
        'mv -f ' + shellQuote(remote_new) + ' ' + shellQuote(remote_bin),
        ...(no_reload ? [] : reloadUnitScript(unit, health_url, true))
      ].join('\n')
      await sshBash(ip, swap_sh, port, false, jump)
      console.log('==> Deployed ' + bin_name + ' on ' + name)
    }
  },
  anydbRollback = async (host_li, opts = {}) => {
    const unit = validUnit(opts.unit || opts.binName),
      bin_name = validUnit(opts.binName || unit),
      remote_bin = '/opt/bin/' + bin_name,
      health_url = opts.healthUrl || ''
    for (const host of host_li) {
      const name = host[HOST_NAME],
        ip = sshHostIp(host, opts.mesh),
        jump = jumpFor(ip, opts.jump || ''),
        port = host[HOST_PORT],
        rb_sh = [
          'set -euo pipefail',
          'test -f ' + shellQuote(remote_bin + '.prev'),
          'mv -f ' +
            shellQuote(remote_bin + '.prev') +
            ' ' +
            shellQuote(remote_bin),
          'chmod 0755 ' + shellQuote(remote_bin),
          ...reloadUnitScript(unit, health_url, false)
        ].join('\n')
      await sshBash(ip, rb_sh, port, false, jump)
      console.log('==> Rolled back ' + bin_name + ' on ' + name)
    }
  },
  anydbStatus = async (host_li, opts = {}) => {
    const unit = validUnit(opts.unit),
      concurrency = opts.concurrency ?? 16,
      sh = [
        'set -euo pipefail',
        'state=$(systemctl is-active ' +
          shellQuote(unit) +
          ' 2>/dev/null || true)',
        '[ -n "$state" ] || state=inactive',
        'pid=$(systemctl show -p MainPID --value ' +
          shellQuote(unit) +
          ' 2>/dev/null || echo 0)',
        'rss=$(if [ "$pid" -gt 0 ] 2>/dev/null && [ -r "/proc/$pid/status" ]; then awk \'/VmRSS/{print $2$3}\' "/proc/$pid/status"; else echo 0kB; fi)',
        'up=$(systemctl show -p ActiveEnterTimestamp --value ' +
          shellQuote(unit) +
          ' 2>/dev/null || echo -)',
        'lvs_out=$(lvs --noheadings --units g -o lv_name,lv_size -S vg_name=vg0 2>/dev/null | awk \'/anydb_raw/{printf "%s=%s,", $1, $2}\' || true)',
        'echo "state=$state pid=$pid rss=$rss lvs=${lvs_out%,} up=$up"'
      ].join('\n')
    return mapLimit(host_li, concurrency, async (host) => {
      const ip = sshHostIp(host, opts.mesh),
        res = await sshBash(
          ip,
          sh,
          host[HOST_PORT],
          true,
          jumpFor(ip, opts.jump || '')
        )
      return {
        name: host[HOST_NAME],
        ok: res.exitCode === 0,
        detail: res.exitCode === 0 ? res.stdout.trim() : res.stderr.trim()
      }
    })
  },
  anydbLogs = async (host_li, opts = {}) => {
    const unit = validUnit(opts.unit),
      lines = Number.isInteger(opts.lines) && opts.lines > 0 ? opts.lines : 100,
      args = [
        'journalctl',
        '-u',
        shellQuote(unit),
        '-n',
        String(lines),
        '--no-pager'
      ]
    if (opts.since) args.push('--since', shellQuote(opts.since))
    const sh = args.join(' ')
    for (const host of host_li) {
      console.log('=== ' + host[HOST_NAME] + ' (' + unit + ') ===')
      const ip = sshHostIp(host, opts.mesh),
        res = await sshBash(
          ip,
          sh,
          host[HOST_PORT],
          true,
          jumpFor(ip, opts.jump || '')
        )
      console.log(res.stdout.trim() || res.stderr.trim())
    }
  },
  anydbDebug = async (host_li, level, opts = {}) => {
    const unit = validUnit(opts.unit),
      clean_level = String(level || '').trim(),
      dropin_dir = '/run/systemd/system/' + unit + '.d',
      dropin_file = dropin_dir + '/debug.conf',
      is_off = clean_level === 'off' || clean_level === 'reset'
    if (!is_off && !/^[a-zA-Z0-9_,=:-]+$/.test(clean_level)) {
      throw new Error('Invalid RUST_LOG level: ' + clean_level)
    }
    const sh = is_off
      ? [
          'set -euo pipefail',
          'rm -f ' + shellQuote(dropin_file),
          'rmdir ' + shellQuote(dropin_dir) + ' 2>/dev/null || true',
          'systemctl daemon-reload',
          'systemctl restart ' + shellQuote(unit)
        ].join('\n')
      : [
          'set -euo pipefail',
          'mkdir -p ' + shellQuote(dropin_dir),
          "printf '[Service]\\nEnvironment=RUST_LOG=%s\\n' " +
            shellQuote(clean_level) +
            ' > ' +
            shellQuote(dropin_file),
          'systemctl daemon-reload',
          'systemctl restart ' + shellQuote(unit)
        ].join('\n')
    for (const host of host_li) {
      const ip = sshHostIp(host, opts.mesh)
      await sshBash(
        ip,
        sh,
        host[HOST_PORT],
        false,
        jumpFor(ip, opts.jump || '')
      )
      console.log(
        '==> ' +
          host[HOST_NAME] +
          ' ' +
          unit +
          (is_off ? ' debug cleared' : ' RUST_LOG=' + clean_level)
      )
    }
  },
  anydbExpandLv = async (host_li, opts = {}) => {
    const lv_idx = opts.lvIdx ?? 0,
      size = validSizeSpec(opts.size),
      is_add = size.startsWith('+'),
      want_bytes = sizeToBytes(size),
      lv_name = Number.isInteger(lv_idx) ? 'anydb_raw' + lv_idx : String(lv_idx)
    if (!/^anydb_raw[0-9]*$/.test(lv_name)) {
      throw new Error('Invalid raw LV name: ' + lv_name)
    }
    const lv_path = '/dev/vg0/' + lv_name,
      dry_run = opts.yes !== true
    for (const host of host_li) {
      const sh = [
        'set -euo pipefail',
        'vg_free=$(vgs --noheadings --units b --nosuffix -o vg_free vg0 | tr -d "[:space:]")',
        'cur=$(lvs --noheadings --units b --nosuffix -o lv_size ' +
          shellQuote('vg0/' + lv_name) +
          ' | tr -d "[:space:]")',
        is_add
          ? 'need=' + String(want_bytes)
          : 'need=$(( ' + String(want_bytes) + ' - cur ))',
        'echo "lv=' + lv_path + ' cur_b=$cur vg_free_b=$vg_free need_b=$need"',
        'if (( need <= 0 )); then echo "already >= target"; exit 0; fi',
        'if (( vg_free < need )); then echo "insufficient vg_free" >&2; exit 1; fi',
        ...(dry_run
          ? ['echo "dry-run: pass --yes to execute lvextend"']
          : ['lvextend -L ' + shellQuote(size) + ' ' + shellQuote(lv_path)])
      ].join('\n')
      const ip = sshHostIp(host, opts.mesh),
        res = await sshBash(
          ip,
          sh,
          host[HOST_PORT],
          false,
          jumpFor(ip, opts.jump || '')
        )
      console.log('[' + host[HOST_NAME] + '] ' + res.stdout.trim())
    }
  }
