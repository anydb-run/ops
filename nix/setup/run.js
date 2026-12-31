#!/usr/bin/env bun

import read from '@1-/read'
import CONF_HOST_LI from 'conf/HOST.js'
import { argv, env, exit } from 'node:process'
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import { HOST_IPV4, HOST_NAME, HOST_PORT } from 'lib/host/flat.js'
import {
  IMG_RAW_BYTES,
  IMG_SHA256,
  IMG_STATIC_BUSYBOX,
  IMG_STATIC_ZSTD,
  IMG_ZST,
  bootImgBuild,
  sysBuild
} from '../lib/build.js'
import {
  resetPreflight,
  PRE_IMAGE,
  PRE_DISK_BYTES,
  PRE_SYSTEM
} from './lib/preflight.js'
import { diskProbe } from '../lib/disk/probe.js'
import { hostDiskLayout } from '../lib/disk/preview.js'
import { diskPlan, PLAN_MIN_DISK } from '../lib/disk/plan.js'
import { hostDeployLi, OPT_PREBUILT } from '../lib/deploy.js'
import nixGen from '../lib/gen.js'
import { hostLiResolve } from '../lib/host.js'
import { anydbPlan } from '../lib/sync.js'
import { SSH_PUB } from '../lib/path.js'
import { sshBash, sshBootId } from '../lib/ssh.js'
import { contaboDebianReinstall } from './lib/contabo.js'
import { COMPACT_SH } from './lib/compact.js'
import { ddFlash } from './lib/dd.js'
import { targetCheck } from './lib/target.js'
import { rootReport } from './lib/rootVerify.js'
import { hostVerify } from './lib/verify.js'
import { waitBoot } from './lib/wait.js'
import { bootIdCheck, waitCheck } from './lib/bootId.js'

const cli = await yargs(hideBin(argv))
  .scriptName('nix/setup/run.js')
  .usage(
    'Usage: $0 <host...> --yes [--reset] [--boot-only] [--target-ip <ip>] [--wait <sec>] [--jump <host>]'
  )
  .demandCommand(1, 'Specify at least one host name or IP')
  .option('reset', {
    type: 'boolean',
    default: false,
    description: 'Reinstall target to Debian via Contabo API before flashing'
  })
  .option('boot-only', {
    type: 'boolean',
    default: false,
    description: 'Only flash Layer 1 boot image without running deploy.js'
  })
  .option('yes', {
    alias: 'y',
    type: 'boolean',
    default: false,
    description: 'Confirm destructive disk overwrite without prompt'
  })
  .option('target-ip', {
    type: 'string',
    description: 'Override SSH IP used to connect before flashing'
  })
  .option('wait', {
    type: 'number',
    default: 240,
    description: 'Seconds to wait for rebooted host SSH'
  })
  .option('jump', {
    alias: 'J',
    type: 'string',
    default: '',
    description: 'SSH jump host (defaults to OPS_SSH_JUMP)'
  })
  .help()
  .parse()

if (!cli.yes) {
  console.error('Refusing destructive raw disk overwrite without --yes.')
  exit(1)
}

const host_li = hostLiResolve(cli._)
waitCheck(cli.wait)
targetCheck(host_li, cli.targetIp, cli.reset, CONF_HOST_LI)
// Deployment and rsync use sshOptLi() without an explicit jump argument.
if (cli.jump) env.OPS_SSH_JUMP = cli.jump
await nixGen()

const pub_key = cli.reset ? (await read(SSH_PUB)).trim() : ''

for (const item of host_li) {
  const name = item[HOST_NAME],
    final_ip = item[HOST_IPV4],
    connect_ip = cli.targetIp ?? final_ip,
    port = item[HOST_PORT]

  if (!cli.reset) await anydbPlan([name])
  console.log('==> Building minimal boot raw image for ' + name + '...')
  const prepared = cli.reset
      ? await resetPreflight(item, cli.jump)
      : [await bootImgBuild(name), 0],
    img = prepared[PRE_IMAGE],
    expected = prepared[PRE_DISK_BYTES],
    zst_path = img[IMG_ZST],
    sha256 = img[IMG_SHA256],
    static_zstd = img[IMG_STATIC_ZSTD],
    static_busybox = img[IMG_STATIC_BUSYBOX]

  console.log('==> Image ready: ' + zst_path + ' (sha256=' + sha256 + ')')

  const previous = bootIdCheck(await sshBootId(connect_ip, port, cli.jump))
  let old_boot_id = previous
  if (cli.reset) {
    console.log('==> Resetting ' + name + ' (' + connect_ip + ') to Debian...')
    await contaboDebianReinstall(name, connect_ip, pub_key)
    old_boot_id = await waitBoot(
      connect_ip,
      name,
      previous,
      'debian',
      cli.wait,
      port,
      cli.jump
    )
  }

  const [disk, bytes, sector] = await diskProbe(
      name,
      connect_ip,
      port,
      cli.jump
    ),
    plan = diskPlan(
      bytes,
      sector,
      img[IMG_RAW_BYTES],
      await hostDiskLayout(name)
    )
  if (expected && bytes !== expected)
    throw new Error('Disk capacity changed since reset')
  await ddFlash(
    name,
    connect_ip,
    disk,
    bytes,
    zst_path,
    sha256,
    static_zstd,
    static_busybox,
    plan[PLAN_MIN_DISK],
    old_boot_id,
    port,
    cli.jump
  )

  console.log(
    '==> Waiting up to ' +
      cli.wait +
      's for ' +
      name +
      ' (' +
      final_ip +
      ':' +
      port +
      ') to boot...'
  )
  const installed = await waitBoot(
      final_ip,
      name,
      old_boot_id,
      'nixos',
      cli.wait,
      port,
      cli.jump
    ),
    verify = async (full) => {
      const report = await hostVerify(name, final_ip, full, port, cli.jump)
      if (rootReport(report).get('boot_id') !== installed)
        throw new Error('Boot changed during installation')
      console.log(report)
    }

  console.log(
    '==> Verifying booted Layer 1 on ' + name + ' (' + final_ip + ')...'
  )
  await verify(false)

  if (!cli.bootOnly) {
    console.log('==> Deploying full Layer 2 + Layer 3 to ' + name + '...')
    const systems = prepared[PRE_SYSTEM]
      ? [prepared[PRE_SYSTEM]]
      : await sysBuild([item])
    await hostDeployLi([item], [[OPT_PREBUILT, systems]])
    console.log(
      '==> Compacting, recompressing, and deduplicating ' + name + '...'
    )
    const compact = await sshBash(final_ip, COMPACT_SH, port, false, cli.jump)
    console.log(compact.stdout.trim())
    console.log(
      '==> Verifying full system on ' + name + ' (' + final_ip + ')...'
    )
    await verify(true)
  }
}
