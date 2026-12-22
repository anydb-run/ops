#!/usr/bin/env bun

import { argv } from 'node:process'
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import { HOST_IPV4, HOST_NAME, HOST_PORT } from 'lib/host/flat.js'
import { hostLiResolve } from '../lib/host.js'
import { hostVerify } from './lib/verify.js'

const cli = await yargs(hideBin(argv))
    .scriptName('nix/setup/verify.js')
    .usage('Usage: $0 [host...] [--boot-only] [--jump <host>]')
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
    .parse(),
  host_li = hostLiResolve(cli._)

for (const item of host_li) {
  const name = item[HOST_NAME],
    ip = item[HOST_IPV4],
    port = item[HOST_PORT]
  console.log('=== ' + name + ' (' + ip + ') ===')
  console.log(await hostVerify(ip, !cli.bootOnly, port, cli.jump))
}
