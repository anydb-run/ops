#!/usr/bin/env bun

import { readFile } from 'node:fs/promises'
import { argv, exit } from 'node:process'
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import CONF_ET from 'conf/net/easytier.js'
import { etNodeLi } from 'lib/net/easytier.js'
import {
  MESH_ALIASES,
  MESH_NAME,
  MESH_SSH,
  meshAliasSet,
  meshSshConfBuild
} from 'lib/net/sshMesh.js'
import { SSH_KEY, SSH_PUB } from './lib/path.js'
import { meshResolve, sha256Hex } from './ssh/lib/cmd.js'
import { nodeSync, probeNode } from './ssh/lib/sync.js'

const cli = await yargs(hideBin(argv))
    .scriptName('nix/ssh.sync.js')
    .usage('Usage: $0 [node...] [--dry-run] [--no-hosts] [--no-key]')
    .option('dry-run', {
      type: 'boolean',
      default: false,
      description: 'Probe nodes and print planned changes without writing'
    })
    .option('hosts', {
      type: 'boolean',
      default: true,
      description: 'Merge-replace system hosts entries (use --no-hosts to skip)'
    })
    .option('key', {
      type: 'boolean',
      default: true,
      description: 'Sync conf/ssh default keypair (use --no-key to skip)'
    })
    .help()
    .parse(),
  [mesh_li, target_map] = await meshResolve(etNodeLi(CONF_ET)),
  alias_set = meshAliasSet(mesh_li),
  mesh_conf = meshSshConfBuild(mesh_li),
  [key_buf, pub_buf] = await Promise.all([
    readFile(SSH_KEY),
    readFile(SSH_PUB)
  ]),
  bundle = [
    key_buf,
    sha256Hex(key_buf),
    pub_buf.toString('utf8'),
    sha256Hex(pub_buf),
    mesh_conf,
    sha256Hex(mesh_conf),
    mesh_li,
    alias_set
  ],
  opt_li = [cli.dryRun, cli.hosts, cli.key],
  filter_li = cli._.map((s) => String(s).toLowerCase()),
  explicit = filter_li.length > 0,
  selected_li = explicit
    ? mesh_li.filter(
        (item) =>
          filter_li.includes(item[MESH_NAME].toLowerCase()) ||
          item[MESH_ALIASES].some((a) => filter_li.includes(a.toLowerCase()))
      )
    : mesh_li

if (explicit && selected_li.length === 0) {
  console.error('Unknown node(s): ' + filter_li.join(', '))
  exit(1)
}

let failed = false
for (const item of selected_li) {
  const name = item[MESH_NAME],
    raw_ssh = item[MESH_SSH],
    target = raw_ssh === 'local' ? 'local' : target_map.get(name) || name,
    info = await probeNode(target)
  if (!info) {
    console.log('SKIP ' + name + ' (' + target + ' unreachable)')
    if (explicit) failed = true
    continue
  }
  try {
    const status_li = await nodeSync(target, info, bundle, opt_li)
    console.log(
      (cli.dryRun ? 'PLAN ' : 'SYNC ') +
        name +
        ' (' +
        target +
        '): ' +
        status_li.join(' ')
    )
  } catch (err) {
    console.error('FAIL ' + name + ': ' + err.message)
    failed = true
  }
}

if (failed) exit(1)
