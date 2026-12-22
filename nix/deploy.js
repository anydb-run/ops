#!/usr/bin/env bun

import { argv } from 'node:process'
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import {
  OPT_MESH,
  OPT_SYNC_ONLY,
  OPT_UPGRADE_TOOLS,
  hostDeployLi
} from './lib/deploy.js'
import nixGen from './lib/gen.js'
import { hostLiResolve } from './lib/host.js'

const cli = await yargs(hideBin(argv))
  .scriptName('nix/deploy.js')
  .usage('Usage: $0 [host...] [--sync-only] [--upgrade-tools] [--mesh]')
  .option('sync-only', {
    type: 'boolean',
    default: false,
    description: 'Skip Nix build/switch and only rsync disk/ configs'
  })
  .option('upgrade-tools', {
    type: 'boolean',
    default: false,
    description: 'Run /opt/bin/tool-init --upgrade after sync'
  })
  .option('mesh', {
    type: 'boolean',
    default: false,
    description: 'Connect over EasyTier mesh IPs instead of public IPv4'
  })
  .help()
  .parse()

await nixGen()

const host_li = hostLiResolve(cli._)
await hostDeployLi(host_li, [
  [OPT_SYNC_ONLY, cli.syncOnly],
  [OPT_UPGRADE_TOOLS, cli.upgradeTools],
  [OPT_MESH, cli.mesh]
])
