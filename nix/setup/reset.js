#!/usr/bin/env bun

import read from '@1-/read'
import { argv, exit } from 'node:process'
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import { HOST_IPV4, HOST_NAME, HOST_PORT } from 'lib/host/flat.js'
import nixGen from '../lib/gen.js'
import { resetPreflight } from './lib/preflight.js'
import { hostLiResolve } from '../lib/host.js'
import { sshBootId } from '../lib/ssh.js'
import { SSH_PUB } from '../lib/path.js'
import { contaboDebianCheck, contaboDebianReinstall } from './lib/contabo.js'
import { targetCheck } from './lib/target.js'
import { waitBoot } from './lib/wait.js'
import { bootIdCheck, waitCheck } from './lib/bootId.js'

const cli = await yargs(hideBin(argv))
    .scriptName('nix/setup/reset.js')
    .usage('Usage: $0 <host...> --yes [--wait <sec>] [--jump <host>]')
    .demandCommand(1, 'Specify at least one host name or IP')
    .option('plan', {
      type: 'boolean',
      description: 'Read-only estimate on the installed system'
    })
    .option('check', {
      type: 'boolean',
      description:
        'Read-only check of instance identity and Debian availability'
    })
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
  host_li = hostLiResolve(cli._)

if (cli.plan) {
  for (const item of host_li) await resetPreflight(item, cli.jump, true)
  exit(0)
}

if (cli.check) {
  for (const item of host_li) {
    const name = item[HOST_NAME]
    console.log(name, await contaboDebianCheck(name, item[HOST_IPV4]))
  }
  exit(0)
}

if (!cli.yes) {
  console.error('Refusing destructive Contabo reinstall without --yes.')
  exit(1)
}

waitCheck(cli.wait)
targetCheck(host_li)
await nixGen()
const pub_key = (await read(SSH_PUB)).trim()

for (const item of host_li) {
  const name = item[HOST_NAME],
    ip = item[HOST_IPV4],
    port = item[HOST_PORT]

  await resetPreflight(item, cli.jump)
  const previous = bootIdCheck(await sshBootId(ip, port, cli.jump))
  console.log('==> Reinstalling ' + name + ' (' + ip + ') to Debian...')
  const [inst_id, image_id] = await contaboDebianReinstall(name, ip, pub_key)
  console.log(
    '==> Triggered instance=' + inst_id + ' image=' + image_id + ', waiting...'
  )
  await waitBoot(ip, name, previous, 'debian', cli.wait, port, cli.jump)
  console.log('==> Ready (Debian): ' + name + ' (' + ip + ')')
}
