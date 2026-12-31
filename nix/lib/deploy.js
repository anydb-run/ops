import { mkdir } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import { HOST_IPV4, HOST_IPV6, HOST_NAME, HOST_PORT } from 'lib/host/flat.js'
import $ from 'lib/zx.js'
import { srvSwitchCheck } from './anydbSrvConfig.js'
import { mailPlanLoad, mailPlanValidate } from './anydbMailFiles.js'
import { sysBuild } from './build.js'
import { hostMeshIp } from './host.js'
import { keyEnsure, sshBash, sshHostBracket, sshOptLi } from './ssh.js'
import {
  SYNC_CHANGED_LI,
  SYNC_MISE_CHANGED,
  anydbPlan,
  diskSync
} from './sync.js'

const optRead = (opt_li, key, def_val) => {
    const found = opt_li.find(([k]) => k === key)
    return found ? found[1] : def_val
  },
  hostSwitch = async (name, ip, port, sys_path, local_name) => {
    const is_local = name === local_name,
      cur_path = is_local
        ? (await $`readlink -f /run/current-system`.quiet()).stdout.trim()
        : (
            await sshBash(ip, 'readlink -f /run/current-system', port)
          ).stdout.trim()

    if (cur_path === sys_path) {
      console.log(
        '==> ' + name + ' already at ' + sys_path + ', skipping Nix switch'
      )
      return
    }
    console.log('==> Switching Nix system on ' + name + ' (' + ip + ')...')
    if (is_local) {
      await $`bash -c ${srvSwitchCheck}`
      await $`nix-env -p /nix/var/nix/profiles/system --set ${sys_path}`
      await $`NIXOS_NO_CHECK=1 ${sys_path + '/bin/switch-to-configuration'} switch`
      return
    }
    await keyEnsure()
    const ssh_opts = '-p ' + port + ' ' + sshOptLi().join(' ')
    // Nix parses --to as a URL authority (requiring [ipv6]) and strips brackets before invoking ssh.
    await $`NIX_SSHOPTS=${ssh_opts} nix-copy-closure --to -s ${'root@' + sshHostBracket(ip)} ${sys_path}`
    const sw_sh = [
      srvSwitchCheck,
      'nix-env -p /nix/var/nix/profiles/system --set ' + sys_path,
      'systemd-run --collect --wait --pipe --service-type=exec --unit=deploy-switch -E NIXOS_NO_CHECK=1 ' +
        sys_path +
        '/bin/switch-to-configuration switch'
    ].join('\n')
    await sshBash(ip, sw_sh, port)
  },
  hostToolEnsure = async (name, ip, port, upgrade_tools, mise_changed) => {
    if (upgrade_tools) {
      console.log('==> Upgrading toolchain on ' + name + '...')
      await sshBash(ip, '/opt/bin/tool-init --upgrade', port)
      return
    }
    console.log('==> Ensuring tools initialized on ' + name + '...')
    await sshBash(ip, '/opt/bin/tool-init', port)
    if (mise_changed) {
      console.log('==> mise config changed, refreshing mise on ' + name + '...')
      await sshBash(ip, '/opt/bin/tool-init mise', port)
    }
  }

export const OPT_SYNC_ONLY = 1,
  OPT_UPGRADE_TOOLS = 2,
  OPT_PREBUILT = 3,
  OPT_MESH = 4,
  OPT_MAIL_PLAN = 5,
  hostDeployOrder = (host_li, plan) => {
    const isSrvHost = (host) => {
        const entry = plan?.get(host[HOST_NAME])
        return Boolean(entry && (entry[4]?.isSrv || entry[3]))
      },
      isCompactOnly = (host) => {
        const entry = plan?.get(host[HOST_NAME])
        return Boolean(
          entry && (entry[4]?.isCompact || entry[1]) && !isSrvHost(host)
        )
      }
    return [
      ...host_li.filter((host) => !isCompactOnly(host)),
      ...host_li.filter((host) => isCompactOnly(host))
    ]
  },
  hostDeployLi = async (host_li, opt_li = [], deps = {}) => {
    const sync_only = optRead(opt_li, OPT_SYNC_ONLY, false),
      upgrade_tools = optRead(opt_li, OPT_UPGRADE_TOOLS, false),
      prebuilt = optRead(opt_li, OPT_PREBUILT, null),
      use_mesh = optRead(opt_li, OPT_MESH, false),
      mail_plan_opt = optRead(opt_li, OPT_MAIL_PLAN, undefined),
      local_name = hostname(),
      planFn = deps.anydbPlan ?? anydbPlan,
      mailPlanLoader = deps.mailPlanLoad ?? mailPlanLoad,
      syncFn = deps.diskSync ?? diskSync,
      switchFn = deps.hostSwitch ?? hostSwitch,
      toolFn = deps.hostToolEnsure ?? hostToolEnsure,
      buildFn = deps.sysBuild ?? sysBuild,
      mail_plan =
        mail_plan_opt === undefined
          ? undefined
          : typeof mail_plan_opt === 'string'
            ? await mailPlanLoader(mail_plan_opt)
            : mailPlanValidate(mail_plan_opt),
      plan_names = host_li.map((host) => host[HOST_NAME]),
      plan =
        mail_plan !== undefined
          ? await planFn(plan_names, { mailPlan: mail_plan })
          : await planFn(plan_names),
      ordered_li = hostDeployOrder(host_li, plan),
      target_ip_li = ordered_li.map((item) => {
        const name = item[HOST_NAME],
          mesh_ip = use_mesh ? String(hostMeshIp(name) || '').trim() : '',
          ip =
            mesh_ip ||
            String(item[HOST_IPV4] || '').trim() ||
            String(item[HOST_IPV6] || '').trim()
        if (!ip) {
          throw new Error('Missing deploy IP for host: ' + name)
        }
        return ip
      }),
      prebuilt_map = prebuilt
        ? new Map(host_li.map((host, i) => [host[HOST_NAME], prebuilt[i]]))
        : null,
      out_li = sync_only
        ? null
        : prebuilt_map
          ? ordered_li.map((host) => prebuilt_map.get(host[HOST_NAME]))
          : await buildFn(ordered_li)

    // Keep one build per target so GC on the builder can reuse foreign kernels.
    if (out_li && !deps.prebuiltSkipRealise) {
      const dir = join(homedir(), '.cache', 'ops', 'systems')
      await mkdir(dir, { recursive: true, mode: 0o700 })
      for (const [i, host] of ordered_li.entries()) {
        const root = join(dir, 'system-' + host[HOST_NAME])
        await $`nix-store --realise ${out_li[i]} --add-root ${root}`.quiet()
      }
    }

    for (let i = 0; i < ordered_li.length; ++i) {
      const item = ordered_li[i],
        name = item[HOST_NAME],
        ip = target_ip_li[i],
        port = item[HOST_PORT]

      if (!sync_only) {
        await switchFn(name, ip, port, out_li[i], local_name)
      }

      console.log('==> Syncing disk/ to ' + name + ' (' + ip + ')...')
      const sync_res = await syncFn(ip, port, name, plan),
        mise_changed = sync_res[SYNC_MISE_CHANGED],
        changed_li = sync_res[SYNC_CHANGED_LI]
      if (changed_li.length > 0) {
        console.log('    synced ' + changed_li.length + ' changed file(s)')
      }

      await toolFn(name, ip, port, upgrade_tools, mise_changed)
      console.log('==> Done ' + name)
    }

    if (!sync_only && !prebuilt && !deps.skipGc) {
      console.log('==> Cleaning unreferenced Nix build caches...')
      const gc = await $`nix-collect-garbage`.quiet().nothrow()
      if (gc.exitCode !== 0) console.warn('Nix GC failed:', gc.stderr.trim())
      else console.log(gc.stdout.trim().split('\n').at(-1))
    }
  }
