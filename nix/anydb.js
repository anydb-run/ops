#!/usr/bin/env bun

import { argv } from 'node:process'
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import {
  anydbDebug,
  anydbExpandLv,
  anydbLogs,
  anydbPush,
  anydbRollback,
  anydbStatus
} from './lib/anydbOps.js'
import anydbTarget from './lib/anydbTarget.js'
import { hostLiResolve } from './lib/host.js'

await yargs(hideBin(argv))
  .scriptName('nix/anydb.js')
  .demandCommand(1)
  .option('unit', {
    type: 'string',
    default: 'anydbd',
    description: 'Target systemd unit (anydbd, anydb-compactd, anydb-mail)'
  })
  .option('jump', {
    alias: 'J',
    type: 'string',
    default: '',
    description: 'SSH jump host'
  })
  .option('mesh', {
    type: 'boolean',
    default: false,
    description:
      'Connect SSH management over EasyTier mesh IPs instead of public IPv4'
  })
  .command(
    'push <bin> [hosts..]',
    'Verify and deploy a binary one host at a time',
    (y) =>
      y
        .positional('bin', {
          type: 'string',
          describe: 'Local ELF binary path'
        })
        .option('reload', {
          type: 'boolean',
          default: true,
          description:
            'Use --no-reload to replace the binary without changing service state'
        })
        .option('health-url', { type: 'string', default: '' }),
    async (args) => {
      const host_li = await anydbTarget(
        args.hosts,
        args.unit,
        args.mesh,
        args.bin
      )
      await anydbPush(host_li, args.bin, {
        unit: args.unit,
        noReload: !args.reload,
        healthUrl: args.healthUrl,
        jump: args.jump,
        mesh: args.mesh
      })
    }
  )
  .command(
    'rollback [hosts..]',
    'Restore /opt/bin/<bin>.prev and verify the running binary sequentially',
    (y) => y.option('health-url', { type: 'string', default: '' }),
    async (args) => {
      const host_li = await anydbTarget(args.hosts, args.unit, args.mesh)
      await anydbRollback(host_li, {
        unit: args.unit,
        healthUrl: args.healthUrl,
        jump: args.jump,
        mesh: args.mesh
      })
    }
  )
  .command(
    'status [hosts..]',
    'Query service status and raw LV sizes with bounded concurrency',
    (y) => y.option('concurrency', { type: 'number', default: 16 }),
    async (args) => {
      const host_li = hostLiResolve(args.hosts || []),
        rows = await anydbStatus(host_li, {
          unit: args.unit,
          concurrency: args.concurrency,
          jump: args.jump,
          mesh: args.mesh
        })
      for (const row of rows) {
        console.log(
          row.name + '\t' + (row.ok ? 'OK' : 'ERR') + '\t' + row.detail
        )
      }
    }
  )
  .command(
    'logs [hosts..]',
    'Fetch recent journald logs for unit',
    (y) =>
      y
        .option('lines', { alias: 'n', type: 'number', default: 100 })
        .option('since', { type: 'string', default: '' }),
    async (args) => {
      const host_li = hostLiResolve(args.hosts || [])
      await anydbLogs(host_li, {
        unit: args.unit,
        lines: args.lines,
        since: args.since,
        jump: args.jump,
        mesh: args.mesh
      })
    }
  )
  .command(
    'debug <level> [hosts..]',
    'Set ephemeral /run/systemd drop-in RUST_LOG=<level> (or "off" to clear)',
    (y) => y.positional('level', { type: 'string' }),
    async (args) => {
      const host_li = await anydbTarget(args.hosts, args.unit, args.mesh)
      await anydbDebug(host_li, args.level, {
        unit: args.unit,
        jump: args.jump,
        mesh: args.mesh
      })
    }
  )
  .command(
    'expand-lv <size> [hosts..]',
    'Safely extend /dev/vg0/anydb_raw<idx> after verifying vg_free',
    (y) =>
      y
        .positional('size', { type: 'string', describe: 'e.g. 100G or +20G' })
        .option('lv-idx', { type: 'number', default: 0 })
        .option('yes', { alias: 'y', type: 'boolean', default: false }),
    async (args) => {
      const host_li = await anydbTarget(
        args.hosts,
        args.unit,
        args.mesh,
        '',
        true
      )
      await anydbExpandLv(host_li, {
        lvIdx: args.lvIdx,
        size: args.size,
        yes: args.yes,
        jump: args.jump,
        mesh: args.mesh
      })
    }
  )
  .help()
  .strict()
  .parse()
