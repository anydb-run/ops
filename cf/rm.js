#!/usr/bin/env bun
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import { CF_ID, CF_TOKEN } from 'conf/cloud/cloudflare/i18n.site.js'
import {
  cfWorkerRm,
  workerNameFromPath,
  workerPathClean
} from '_/lib/worker.js'

const argv = yargs(hideBin(process.argv))
    .usage('Usage: $0 <path>\nExample: $0 monitor')
    .command(
      '$0 <path>',
      'Delete a deployed Cloudflare Worker script by path',
      (cmd) =>
        cmd.positional('path', {
          describe: 'Relative worker path (e.g. monitor or cert)',
          type: 'string'
        })
    )
    .strict()
    .help()
    .parseSync(),
  rel_path = workerPathClean(argv.path),
  name = workerNameFromPath(rel_path),
  deleted = await cfWorkerRm(CF_TOKEN, CF_ID, name)

console.log(
  deleted
    ? 'Deleted worker: ' + name
    : 'Worker not found (already deleted): ' + name
)
