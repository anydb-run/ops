#!/usr/bin/env bun
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import { workerSqlInit } from '_/lib/sqlInit.js'
import { workerPathClean } from '_/lib/worker.js'

const argv = yargs(hideBin(process.argv))
    .usage(
      'Usage: $0 <path> [--ssh <host>] [--binding <name>]\nExample: $0 ops --ssh c1'
    )
    .command(
      '$0 <path>',
      'Scan and execute colocated .sql files under cf/<path>/src/',
      (cmd) =>
        cmd
          .positional('path', {
            describe: 'Relative worker path (e.g. ops)',
            type: 'string'
          })
          .option('ssh', {
            describe: 'SSH jump host with Bun for executing SQL remotely',
            type: 'string'
          })
          .option('binding', {
            describe: 'Hyperdrive binding name in wrangler.js',
            type: 'string'
          })
    )
    .strict()
    .help()
    .parseSync(),
  rel_path = workerPathClean(argv.path),
  worker_dir = join(import.meta.dirname, rel_path),
  wrangler_path = join(worker_dir, 'wrangler.js'),
  cfg = existsSync(wrangler_path)
    ? (await import('./' + rel_path + '/wrangler.js')).default
    : {},
  ssh_host = argv.ssh ?? process.env.OPS_SQL_SSH ?? '',
  [file_count, stmt_count] = await workerSqlInit(
    worker_dir,
    cfg,
    ssh_host,
    argv.binding ?? ''
  )

console.log(
  'SQL init done: ' + file_count + ' files, ' + stmt_count + ' statements'
)
