#!/usr/bin/env bun
import { argv } from 'node:process'
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import { DEFAULT_ACTION, binDeploy } from './lib/deploy.js'

const cli = await yargs(hideBin(argv))
    .scriptName('soft/deploy.js')
    .usage(
      'Usage: $0 <soft> [--unit <name>] [--bin <name>] [--user <name>] [--pkg <crate>] [--src <remote_dir>] [--features <list>] [--local-bin <path>] [--action reload|restart] [--dry-run]'
    )
    .demandCommand(1, 'Please provide a soft service name')
    .option('unit', {
      type: 'string',
      description: 'Systemd unit name (defaults to --bin or soft name)'
    })
    .option('bin', {
      type: 'string',
      description: 'Binary filename placed under /opt/bin'
    })
    .option('user', {
      type: 'string',
      description: 'Unix user/group owning the binary (defaults to unit)'
    })
    .option('pkg', {
      type: 'string',
      description: 'Cargo package name passed to -p'
    })
    .option('src', {
      type: 'string',
      default: '',
      description: 'Remote workspace path for on-host cargo build'
    })
    .option('features', {
      type: 'string',
      default: '',
      description: 'Comma-separated Cargo features'
    })
    .option('local-bin', {
      type: 'string',
      default: '',
      description: 'Prebuilt local binary uploaded via atomic rsync'
    })
    .option('action', {
      type: 'string',
      choices: ['reload', 'restart'],
      default: DEFAULT_ACTION,
      description: 'Systemd lifecycle action after binary swap'
    })
    .option('dry-run', {
      type: 'boolean',
      default: false,
      description: 'Print deployment plan without modifying remote hosts'
    })
    .help()
    .parse(),
  srv = String(cli._[0]),
  bin = cli.bin || cli.unit || srv,
  unit = cli.unit || bin,
  plan_li = await binDeploy({
    srv,
    unit,
    bin,
    user: cli.user || unit,
    pkg: cli.pkg || bin,
    src: cli.src,
    features: cli.features,
    local_bin: cli.localBin,
    action: cli.action,
    dry_run: cli.dryRun
  })

console.log(JSON.stringify(plan_li, null, 2))
