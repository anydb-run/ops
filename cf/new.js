#!/usr/bin/env bun
import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import { confRelPath } from 'lib/conf.js'
import { workerNameFromPath, workerPathClean } from '_/lib/worker.js'

const TMPL_DIR = join(import.meta.dirname, '_/tmpl'),
  fileWrite644 = async (file_path, text) => {
    await writeFile(file_path, text, 'utf8')
    await chmod(file_path, 0o644)
  },
  copyRender = async (src_dir, dst_dir, name) => {
    await mkdir(dst_dir, { recursive: true })
    const entry_li = await readdir(src_dir, { withFileTypes: true })
    for (const entry of entry_li) {
      const src_path = join(src_dir, entry.name),
        dst_path = join(dst_dir, entry.name)
      if (entry.isDirectory()) {
        await copyRender(src_path, dst_path, name)
        continue
      }
      const raw = await readFile(src_path, 'utf8')
      await fileWrite644(dst_path, raw.replaceAll('__NAME__', name))
    }
  },
  wranglerText = (cron, pg_rel) => {
    const field_li = []
    if (cron) field_li.push("  cron: '" + cron + "'")
    if (pg_rel) field_li.push("  hyperdrive: '" + pg_rel + "'")
    if (field_li.length === 0) return 'export default {}\n'
    return ['export default {', field_li.join(',\n'), '}', ''].join('\n')
  },
  pgFetchText = () =>
    [
      "import { pgBind } from '_/lib/db/pg.js'",
      "import { pgOne0 } from 'lib/db/pg.js'",
      '',
      'const PG = /* @__PURE__ */ pgBind()',
      '',
      'export default async () => {',
      "  const server_time = await PG((sql) => pgOne0(sql, 'SELECT now()'))",
      '  return Response.json({ ok: true, server_time })',
      '}',
      ''
    ].join('\n'),
  pgScheduledText = () =>
    [
      "import { pgBind } from '_/lib/db/pg.js'",
      "import { pgOne0 } from 'lib/db/pg.js'",
      '',
      'const PG = /* @__PURE__ */ pgBind(),',
      '  run = async (cron) => {',
      "    const server_time = await PG((sql) => pgOne0(sql, 'SELECT now()'))",
      "    console.log('cron ' + cron + ' ' + server_time)",
      '  }',
      '',
      'export default (controller, _env, ctx) => {',
      '  ctx.waitUntil(run(controller.cron))',
      '}',
      ''
    ].join('\n'),
  argv = yargs(hideBin(process.argv))
    .usage(
      'Usage: $0 <path> [--cron <expr>] [--pg <db_conf>]\nExample: $0 monitor --cron "*/5 * * * *" --pg cloud/tidb/pg/ops'
    )
    .command(
      '$0 <path>',
      'Create a new Cloudflare Worker from cf/_/tmpl',
      (cmd) =>
        cmd
          .positional('path', {
            describe: 'Relative worker path (e.g. monitor or db/tidb/monitor)',
            type: 'string'
          })
          .option('cron', {
            describe: 'Cron trigger expression (e.g. "*/5 * * * *")',
            type: 'string'
          })
          .option('pg', {
            describe: 'Postgres config under conf/ (e.g. cloud/tidb/pg/ops)',
            type: 'string'
          })
    )
    .strict()
    .help()
    .parseSync(),
  rel_path = workerPathClean(argv.path),
  name = workerNameFromPath(rel_path),
  target_dir = join(import.meta.dirname, rel_path),
  pg_rel = argv.pg ? confRelPath('cloud/tidb', argv.pg) : ''

if (existsSync(target_dir)) {
  throw new Error('Worker directory already exists: ' + target_dir)
}

await copyRender(TMPL_DIR, target_dir, name)

if (argv.cron || pg_rel) {
  await fileWrite644(
    join(target_dir, 'wrangler.js'),
    wranglerText(argv.cron, pg_rel)
  )
}

if (pg_rel) {
  const src_dir = join(target_dir, 'src')
  await fileWrite644(join(src_dir, 'fetch.js'), pgFetchText())
  await fileWrite644(join(src_dir, 'scheduled.js'), pgScheduledText())
}

console.log('Created worker: cf/' + rel_path + ' (name=' + name + ')')
console.log('Deploy: ./cf/deploy.js ' + rel_path)
