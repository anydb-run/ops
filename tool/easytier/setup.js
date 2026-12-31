#!/usr/bin/env bun

import { argv, exit } from 'node:process'
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import CONF_ET from 'conf/net/easytier.js'
import {
  ET_NAME,
  ET_OS,
  ET_OS_LINUX_ARM64,
  ET_OS_LINUX_X64,
  ET_OS_MAC_ARM64,
  ET_OS_NIXOS,
  ET_OS_WIN_ARM64,
  ET_OS_WIN_X64,
  etNodeByName,
  etNodeLi
} from 'lib/net/easytier.js'
import linuxInstall from './lib/linux.js'
import macInstall from './lib/mac.js'
import winInstall from './lib/win.js'

const INSTALLER_MAP = new Map([
    [ET_OS_MAC_ARM64, macInstall],
    [ET_OS_LINUX_X64, linuxInstall],
    [ET_OS_LINUX_ARM64, linuxInstall],
    [ET_OS_WIN_X64, winInstall],
    [ET_OS_WIN_ARM64, winInstall]
  ]),
  cli = await yargs(hideBin(argv))
    .scriptName('tool/easytier/setup.js')
    .usage('Usage: $0 [node...] [--all] [--stage-local]')
    .option('all', {
      type: 'boolean',
      default: false,
      description: 'Deploy to all non-NixOS nodes in conf/net/easytier.js'
    })
    .option('stage-local', {
      type: 'boolean',
      default: false,
      description: 'Only install the local Mac configuration without restarting'
    })
    .option('name', {
      type: 'string',
      default: 'zm2',
      description: 'Node name alias for "local"'
    })
    .help()
    .parse(),
  all_node_li = etNodeLi(CONF_ET),
  raw_target_li = cli.all
    ? all_node_li.filter((n) => n[ET_OS] !== ET_OS_NIXOS).map((n) => n[ET_NAME])
    : cli._.map((t) => (String(t) === 'local' ? cli.name : String(t)))

if (
  cli.stageLocal &&
  (cli.all ||
    cli._.length !== 1 ||
    cli._[0] !== 'local' ||
    etNodeByName(cli.name, all_node_li)?.[ET_OS] !== ET_OS_MAC_ARM64)
) {
  console.error('--stage-local requires exactly one local Mac target')
  exit(1)
}

if (raw_target_li.length === 0) {
  console.error('Specify node name(s) or --all')
  exit(1)
}

for (const name of raw_target_li) {
  const node = etNodeByName(name, all_node_li)
  if (!node) {
    console.error('Unknown node: ' + name)
    exit(1)
  }
  const os_kind = node[ET_OS]
  if (os_kind === ET_OS_NIXOS) {
    console.log(
      '==> Skipping NixOS node ' +
        name +
        ' (deploy via ./nix/deploy.js ' +
        name +
        ')'
    )
    continue
  }
  const install = INSTALLER_MAP.get(os_kind)
  if (!install) {
    console.error('No installer for OS kind ' + os_kind + ' on ' + name)
    exit(1)
  }
  if (cli.stageLocal) await macInstall(node, all_node_li, CONF_ET, true)
  else await install(node, all_node_li, CONF_ET)
}
