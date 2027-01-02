import $ from 'lib/zx.js'
import { VPS_SOFT, vpsConfMapLoad } from '../../nix/lib/gen.js'
import { hostGenObjLi } from '../../nix/lib/host.js'
import {
  keyEnsure,
  sshBash,
  sshHostBracket,
  sshOptLi
} from '../../nix/lib/ssh.js'

const DEFAULT_BIN_DIR = '/opt/bin',
  shellQuote = (val) => "'" + String(val).replaceAll("'", "'\\''") + "'",
  hostSoftMapLoad = async (host_li) => {
    const conf_map = await vpsConfMapLoad(),
      out = new Map()
    for (const host of host_li) {
      const resolved = conf_map.get(host.name)
      out.set(host.name, resolved ? resolved[VPS_SOFT] : [])
    }
    return out
  },
  softHostLi = (soft_name, host_li, conf_map) =>
    host_li.filter((host) => {
      const soft_li = conf_map.get(host.name) || []
      return soft_li.includes(soft_name)
    }),
  remoteReloadCmd = (unit, action = DEFAULT_ACTION) => {
    if (action !== 'reload' && action !== 'restart') {
      throw new Error('Invalid action: ' + action)
    }
    const quoted = shellQuote(unit)
    return [
      'set -euo pipefail',
      'systemctl ' + action + ' ' + quoted + ' || systemctl start ' + quoted,
      'systemctl is-active --quiet ' + quoted
    ].join('\n')
  },
  remoteBuildCmd = ({ src_dir, pkg, bin, user, features = '' }) => {
    const flag = features ? ' --features ' + shellQuote(features) : ''
    return [
      'set -euo pipefail',
      'cd ' + shellQuote(src_dir),
      'RUSTFLAGS="-C target-cpu=native -C opt-level=3" cargo build --release -p ' +
        shellQuote(pkg) +
        flag,
      'install -m 0755 -o ' +
        shellQuote(user) +
        ' -g ' +
        shellQuote(user) +
        ' "${CARGO_TARGET_DIR:-target}/release/' +
        bin +
        '" ' +
        shellQuote(DEFAULT_BIN_DIR + '/' + bin + '.new'),
      'mv -f ' +
        shellQuote(DEFAULT_BIN_DIR + '/' + bin + '.new') +
        ' ' +
        shellQuote(DEFAULT_BIN_DIR + '/' + bin)
    ].join('\n')
  },
  deployPlanBuild = ({
    srv,
    unit = srv,
    bin = unit,
    user = unit,
    pkg = bin,
    src = '',
    features = '',
    local_bin = '',
    action = DEFAULT_ACTION,
    host_li = []
  }) => {
    if (!srv) throw new Error('Missing service name')
    if (action !== 'reload' && action !== 'restart') {
      throw new Error('Invalid action: ' + action)
    }
    return host_li.map((host) => {
      const mode = local_bin ? 'upload' : 'remote-build',
        ip = String(host.ipv4 || '').trim() || String(host.ipv6 || '').trim()
      if (!ip) {
        throw new Error('Missing deploy IP for host: ' + host.name)
      }
      return {
        name: host.name,
        ip,
        port: host.port || 22,
        system: host.system,
        srv,
        unit,
        bin,
        user,
        pkg,
        src,
        features,
        local_bin,
        action,
        mode,
        reload_cmd: remoteReloadCmd(unit, action),
        build_cmd:
          mode === 'remote-build' && src
            ? remoteBuildCmd({ src_dir: src, pkg, bin, user, features })
            : ''
      }
    })
  }

export const DEFAULT_ACTION = 'reload',
  binDeploy = async (opts) => {
    const all_host_li = opts.host_li || hostGenObjLi(),
      conf_map = opts.conf_map || (await hostSoftMapLoad(all_host_li)),
      target_li = softHostLi(opts.srv, all_host_li, conf_map),
      plan_li = deployPlanBuild({ ...opts, host_li: target_li })
    if (opts.dry_run) return plan_li
    if (plan_li.length === 0) {
      throw new Error('No hosts enable soft service: ' + opts.srv)
    }
    for (const step of plan_li) {
      if (!String(step.ip || '').trim()) {
        throw new Error('Missing deploy IP for host: ' + step.name)
      }
    }
    for (const step of plan_li) {
      const ip = String(step.ip).trim()
      if (step.mode === 'upload') {
        await keyEnsure()
        const rsh = 'ssh -p ' + step.port + ' ' + sshOptLi().join(' '),
          dest =
            'root@' +
            sshHostBracket(ip) +
            ':' +
            DEFAULT_BIN_DIR +
            '/' +
            step.bin
        await $`rsync -avz --delay-updates --chmod=0755 --chown=${step.user + ':' + step.user} -e ${rsh} ${step.local_bin} ${dest}`
      } else {
        if (!step.build_cmd) {
          throw new Error('Missing --src or --local-bin for ' + step.srv)
        }
        await sshBash(ip, step.build_cmd, step.port)
      }
      await sshBash(ip, step.reload_cmd, step.port)
    }
    return plan_li
  }
