#!/usr/bin/env bun
import { existsSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'
import {
  anydbBundleLoad,
  anydbDeployTokenResolve,
  anydbManifestBuild,
  anydbWorkerDeploy
} from '_/lib/anydbDeploy.js'
import {
  BUNDLE_BYTES,
  BUNDLE_DIR,
  BUNDLE_ENTRY,
  BUNDLE_FILE_LI,
  BUNDLE_GZIP,
  workerBundle
} from '_/lib/bundle.js'
import { HD_CREATED, HD_ID, cfHyperdriveEnsure } from '_/lib/hyperdrive.js'
import { workerSqlInit } from '_/lib/sqlInit.js'
import {
  cfWorkersSubdomain,
  workerPathClean,
  workerUrlLi,
  wranglerConfigResolve
} from '_/lib/worker.js'
import { CF_ID, CF_TOKEN } from 'conf/cloud/cloudflare/i18n.site.js'
import prepareSecrets from '../tool/lib/site/cf/secret.js'
import { confRelPath } from 'lib/conf.js'

const cmdRun = (cmd_li, cwd, env) => {
    const res = Bun.spawnSync(cmd_li, {
      cwd,
      env,
      stdout: 'inherit',
      stderr: 'inherit'
    })
    if (!res.success) throw new Error('Command failed: ' + cmd_li[0])
  },
  depsEnsure = async (dir) => {
    const pkg_path = join(dir, 'package.json')
    if (!existsSync(pkg_path)) return
    const pkg = JSON.parse(await readFile(pkg_path, 'utf8')),
      dep_count = Object.keys(pkg.dependencies ?? {}).length
    if (dep_count === 0 || existsSync(join(dir, 'node_modules'))) return
    cmdRun(['bun', 'i'], dir)
  },
  argv = yargs(hideBin(process.argv))
    .usage('Usage: $0 <path> [--sql] [--ssh <host>]\nExample: $0 ops --sql')
    .command('$0 <path>', 'Deploy a Cloudflare Worker under cf/', (cmd) =>
      cmd
        .positional('path', {
          describe: 'Relative worker path (e.g. ops)',
          type: 'string'
        })
        .option('refresh-saas', {
          describe:
            'Refresh the ops Worker secret after account or zone changes',
          type: 'boolean',
          default: false
        })
        .option('sql', {
          describe: 'Run colocated pg.sql initialization before deploy',
          type: 'boolean',
          default: false
        })
        .option('ssh', {
          describe: 'SSH jump host for --sql remote execution',
          type: 'string'
        })
        .option('target', {
          describe: 'Deploy target (cf or anydb)',
          choices: ['cf', 'anydb'],
          default: 'cf'
        })
        .option('anydb-url', {
          describe: 'AnyDB server base URL when --target anydb',
          type: 'string'
        })
        .option('anydb-token', {
          describe:
            'AnyDB API bearer token when --target anydb (prefer ANYDB_API_TOKEN or --anydb-token-file)',
          type: 'string'
        })
        .option('anydb-token-file', {
          describe:
            'Path to 0600 file containing AnyDB API bearer token when --target anydb',
          type: 'string'
        })
        .option('tenant', {
          describe: 'AnyDB tenant id when --target anydb',
          type: 'number',
          default: 0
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
  anydb_endpoint =
    argv.target === 'anydb'
      ? String(argv.anydbUrl ?? process.env.ANYDB_URL ?? '').trim()
      : '',
  anydb_token =
    argv.target === 'anydb'
      ? anydbDeployTokenResolve(
          process.env,
          argv.anydbToken,
          argv.anydbTokenFile
        )
      : ''

if (argv.target === 'anydb' && argv.anydbToken) {
  console.warn(
    'Warning: --anydb-token via CLI args exposes secrets in process listings; prefer ANYDB_API_TOKEN or --anydb-token-file (0600)'
  )
}

if (argv.target === 'anydb' && !anydb_endpoint) {
  throw new Error(
    'Missing AnyDB deploy endpoint: pass --anydb-url or set ANYDB_URL'
  )
}

await depsEnsure(import.meta.dirname)
await depsEnsure(worker_dir)

if (argv.target === 'anydb') {
  const dist_dir_name = '.wrangler.dist',
    dist_dir_path = join(worker_dir, dist_dir_name)
  try {
    const bundled = await workerBundle(
        worker_dir,
        cfg.main ?? 'src/index.js',
        dist_dir_name
      ),
      chunk_map = await anydbBundleLoad(worker_dir, bundled),
      manifest = anydbManifestBuild(
        rel_path,
        cfg,
        bundled,
        chunk_map,
        argv.tenant
      ),
      resp = await anydbWorkerDeploy({
        endpoint: anydb_endpoint,
        token: anydb_token,
        manifest,
        chunk_map
      })
    console.log(
      'Deployed to AnyDB: ' +
        manifest.name +
        ' (' +
        manifest.chunk_li.length +
        ' chunks, bindings=' +
        manifest.binding_li.map((b) => b.binding).join(',') +
        ')'
    )
    if (resp?.etag) console.log('ETag: ' + resp.etag)
  } finally {
    await rm(dist_dir_path, { recursive: true, force: true })
  }
  process.exit(0)
}

const bindSecrets = rel_path === 'ops' ? await prepareSecrets(CF_ID) : null

if (argv.sql) {
  await workerSqlInit(
    worker_dir,
    cfg,
    argv.ssh ?? process.env.OPS_SQL_SSH ?? ''
  )
}

const resolved = await wranglerConfigResolve(
    rel_path,
    cfg,
    async (binding, hd_name, conf_path, caching) => {
      const db_rel = confRelPath('cloud/tidb', conf_path),
        origin = (await import('conf/' + db_rel)).default,
        res = await cfHyperdriveEnsure(
          CF_TOKEN,
          CF_ID,
          hd_name,
          origin,
          caching
        )
      console.log(
        'Hyperdrive ' +
          (res[HD_CREATED] ? 'created' : 'updated') +
          ': ' +
          binding +
          ' -> ' +
          res[HD_ID]
      )
      return res[HD_ID]
    }
  ),
  deploy_cfg_name = '.wrangler.deploy.json',
  deploy_cfg_path = join(worker_dir, deploy_cfg_name),
  dist_dir_name = '.wrangler.dist',
  dist_dir_path = join(worker_dir, dist_dir_name)

let bindNewScript
try {
  const bundled = await workerBundle(worker_dir, resolved.main, dist_dir_name)
  resolved.main = bundled[BUNDLE_ENTRY]
  resolved.no_bundle = true
  resolved.find_additional_modules = true
  resolved.base_dir = bundled[BUNDLE_DIR]
  resolved.rules = [{ type: 'ESModule', globs: ['**/*.js'] }]
  console.log(
    'Bundled ' +
      bundled[BUNDLE_DIR] +
      ' (' +
      bundled[BUNDLE_FILE_LI].length +
      ' chunks): ' +
      (bundled[BUNDLE_BYTES] / 1024).toFixed(2) +
      ' KiB (gzip ' +
      (bundled[BUNDLE_GZIP] / 1024).toFixed(2) +
      ' KiB)'
  )
  await writeFile(
    deploy_cfg_path,
    JSON.stringify(resolved, null, 2) + '\n',
    'utf8'
  )
  const wrangler_bin = Bun.which('wrangler'),
    cmd_li = wrangler_bin
      ? [wrangler_bin, 'deploy', '--config', deploy_cfg_name]
      : ['bunx', 'wrangler', 'deploy', '--config', deploy_cfg_name]
  bindNewScript = await bindSecrets?.(CF_TOKEN, resolved.name, argv.refreshSaas)
  cmdRun(cmd_li, worker_dir, {
    ...process.env,
    CLOUDFLARE_API_TOKEN: CF_TOKEN,
    CLOUDFLARE_ACCOUNT_ID: CF_ID,
    CI: '1'
  })
} finally {
  await Promise.all([
    rm(deploy_cfg_path, { force: true }),
    rm(dist_dir_path, { recursive: true, force: true })
  ])
}

await bindNewScript?.()

let url_li = workerUrlLi(resolved, '')
if (url_li.length === 0) {
  const subdomain = await cfWorkersSubdomain(CF_TOKEN, CF_ID)
  url_li = workerUrlLi(resolved, subdomain)
}
url_li.forEach((url) => console.log('URL: ' + url))
