#!/usr/bin/env bun

import { argv, env } from 'node:process'
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import { HOST_IPV4, HOST_NAME, HOST_PORT } from 'lib/host/flat.js'
import { hostLiResolve } from '../lib/host.js'
import { LAYOUT_RAW_CNT } from '../lib/disk/plan.js'
import { diskProbe } from '../lib/disk/probe.js'
import {
  VPS_DISK_LAYOUT,
  VPS_SOFT,
  vpsConfMapLoad,
  vpsConfResolve
} from '../lib/gen.js'
import { sshBash, sshBootId } from '../lib/ssh.js'
import { rebootConfirm, rebootVerify, rebootVolumeCount } from './lib/reboot.js'
import { hostVerify } from './lib/verify.js'

const cli = await yargs(hideBin(argv))
  .scriptName('nix/setup/verify.js')
  .usage(
    'Usage: $0 [host...] [--boot-only] [--jump <host>] [--reboot --yes --wait <sec>]'
  )
  .option('reboot', {
    type: 'boolean',
    description: 'Verify one host before and after a planned reboot'
  })
  .option('yes', {
    type: 'boolean',
    description: 'Confirm the planned reboot'
  })
  .option('wait', {
    type: 'number',
    default: 240,
    description: 'Seconds to wait for a new boot ID'
  })
  .option('boot-only', {
    type: 'boolean',
    default: false,
    description: 'Only run Layer 1 boot verification checks'
  })
  .option('jump', {
    alias: 'J',
    type: 'string',
    default: '',
    description: 'SSH jump host (defaults to OPS_SSH_JUMP)'
  })
  .help()
  .parse()

if (cli.reboot) {
  rebootConfirm(cli._, cli.yes, cli.wait)
  env.OPS_VERIFY_STRICT_HOSTS = '1'
}

for (const item of hostLiResolve(cli._)) {
  const name = item[HOST_NAME],
    ip = item[HOST_IPV4],
    port = item[HOST_PORT],
    verify = () => hostVerify(name, ip, !cli.bootOnly, port, cli.jump)
  console.log('=== ' + name + ' (' + ip + ') ===')
  if (!cli.reboot) {
    console.log(await verify())
    continue
  }
  const conf = (await vpsConfMapLoad()).get(name) ?? vpsConfResolve(),
    raw_cnt = rebootVolumeCount(
      !cli.bootOnly,
      conf[VPS_SOFT],
      conf[VPS_DISK_LAYOUT][LAYOUT_RAW_CNT]
    ),
    [before, after] = await rebootVerify(
      name,
      ip,
      port,
      cli.wait,
      verify,
      () => diskProbe(name, ip, port, cli.jump),
      (script) => sshBash(ip, script, port, false, cli.jump),
      () => sshBootId(ip, port, cli.jump),
      raw_cnt
    )
  console.log('=== Before reboot ===\n' + before)
  console.log('=== After reboot ===\n' + after)
}
