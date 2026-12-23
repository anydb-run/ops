#!/usr/bin/env bun

import read from '@1-/read'
import { hostname } from 'node:os'
import { argv, exit } from 'node:process'
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import { HOST_IPV4, HOST_NAME, HOST_PORT } from 'lib/host/flat.js'
import {
  IMG_SHA256,
  IMG_STATIC_BUSYBOX,
  IMG_STATIC_ZSTD,
  IMG_ZST,
  bootImgBuild
} from '../lib/build.js'
import { hostDeployLi } from '../lib/deploy.js'
import nixGen from '../lib/gen.js'
import { hostLiResolve } from '../lib/host.js'
import { SSH_PUB } from '../lib/path.js'
import { sshBash, sshBootId, sshWait } from '../lib/ssh.js'
import { contaboDebianReinstall } from './lib/contabo.js'
import { ddFlash } from './lib/dd.js'
import { hostVerify } from './lib/verify.js'
import { sshWaitOs } from './lib/wait.js'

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

await nixGen()

const host_li = hostLiResolve(cli._),
  local_name = hostname()

if (!cli.yes) {
  console.error('Refusing destructive raw disk overwrite without --yes.')
  exit(1)
}

for (const item of host_li) {
  if (item[HOST_NAME] === local_name) {
    console.error('Refusing to overwrite current local host: ' + local_name)
    exit(1)
  }
}

const pub_key = cli.reset ? (await read(SSH_PUB)).trim() : ''

for (const item of host_li) {
  const name = item[HOST_NAME],
    final_ip = item[HOST_IPV4],
    connect_ip = cli.targetIp || final_ip,
    port = item[HOST_PORT]

  if (cli.reset) {
    console.log('==> Resetting ' + name + ' (' + connect_ip + ') to Debian...')
    await contaboDebianReinstall(name, connect_ip, pub_key)
    const ready = await sshWaitOs(
      connect_ip,
      'debian',
      cli.wait,
      port,
      cli.jump
    )
    if (!ready) {
      console.error(
        'Host ' +
          name +
          ' (' +
          connect_ip +
          ') did not boot Debian within ' +
          cli.wait +
          's'
      )
      exit(1)
    }
  }

  console.log('==> Building minimal boot raw image for ' + name + '...')
  const img = await bootImgBuild(name),
    zst_path = img[IMG_ZST],
    sha256 = img[IMG_SHA256],
    static_zstd = img[IMG_STATIC_ZSTD],
    static_busybox = img[IMG_STATIC_BUSYBOX]

  console.log('==> Image ready: ' + zst_path + ' (sha256=' + sha256 + ')')

  const old_boot_id = await sshBootId(connect_ip, port, cli.jump)
  await ddFlash(
    connect_ip,
    zst_path,
    sha256,
    static_zstd,
    static_busybox,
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
  const ok = await sshWait(final_ip, cli.wait, port, old_boot_id, cli.jump)
  if (!ok) {
    console.error(
      'Host ' +
        name +
        ' (' +
        final_ip +
        ') did not come back within ' +
        cli.wait +
        's'
    )
    exit(1)
  }

  console.log(
    '==> Verifying booted Layer 1 on ' + name + ' (' + final_ip + ')...'
  )
  console.log(await hostVerify(final_ip, false, port, cli.jump))

  if (!cli.bootOnly) {
    console.log('==> Deploying full Layer 2 + Layer 3 to ' + name + '...')
    await hostDeployLi([item])
    console.log(
      '==> Compacting, recompressing, and deduplicating ' + name + '...'
    )
    await sshBash(
      final_ip,
      'systemctl start disk-compact.service',
      port,
      cli.jump
    )
    console.log(
      '==> Verifying full system on ' + name + ' (' + final_ip + ')...'
    )
    console.log(await hostVerify(final_ip, true, port, cli.jump))
  }
}
