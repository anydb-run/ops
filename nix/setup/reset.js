#!/usr/bin/env bun

import read from '@1-/read'
import { hostname } from 'node:os'
import { argv, exit } from 'node:process'
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import { HOST_IPV4, HOST_NAME, HOST_PORT } from 'lib/host/flat.js'
import { hostLiResolve } from '../lib/host.js'
import { SSH_PUB } from '../lib/path.js'
import { contaboDebianReinstall } from './lib/contabo.js'
import { sshWaitOs } from './lib/wait.js'

const cli = await yargs(hideBin(argv))
    .scriptName('nix/setup/reset.js')
    .usage('Usage: $0 <host...> --yes [--wait <sec>] [--jump <host>]')
    .demandCommand(1, 'Specify at least one host name or IP')
    .option('yes', {
      alias: 'y',
      type: 'boolean',
      default: false,
      description: 'Confirm destructive Contabo Debian reinstall'
    })
    .option('wait', {
      type: 'number',
      default: 240,
      description: 'Seconds to wait for Debian SSH readiness'
    })
    .option('jump', {
      alias: 'J',
      type: 'string',
      default: '',
      description: 'SSH jump host (defaults to OPS_SSH_JUMP)'
    })
    .help()
    .parse(),
  host_li = hostLiResolve(cli._),
  local_name = hostname()

if (!cli.yes) {
  console.error('Refusing destructive Contabo reinstall without --yes.')
  exit(1)
}

for (const item of host_li) {
  if (item[HOST_NAME] === local_name) {
    console.error('Refusing to reinstall current local host: ' + local_name)
    exit(1)
  }
}

const pub_key = (await read(SSH_PUB)).trim()

for (const item of host_li) {
  const name = item[HOST_NAME],
    ip = item[HOST_IPV4],
    port = item[HOST_PORT]

  console.log('==> Reinstalling ' + name + ' (' + ip + ') to Debian...')
  const [inst_id, image_id] = await contaboDebianReinstall(name, ip, pub_key)
  console.log(
    '==> Triggered instance=' + inst_id + ' image=' + image_id + ', waiting...'
  )
  const ok = await sshWaitOs(ip, 'debian', cli.wait, port, cli.jump)
  if (!ok) {
    console.error(
      'Host ' +
        name +
        ' (' +
        ip +
        ') did not boot Debian within ' +
        cli.wait +
        's'
    )
    exit(1)
  }
  console.log('==> Ready (Debian): ' + name + ' (' + ip + ')')
}
