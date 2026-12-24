import { chmod, readdir, readFile, rm } from 'node:fs/promises'
import { builtinModules } from 'node:module'
import { basename, join } from 'node:path'

const NODE_BUILTIN_SET = new Set(
    builtinModules.filter((name) => !name.startsWith('node:'))
  ),
  NODE_PREFIX_PLUGIN = {
    name: 'node-prefix',
    setup: (build) => {
      build.onResolve({ filter: /^[^./]/ }, (args) => {
        if (NODE_BUILTIN_SET.has(args.path)) {
          return { path: 'node:' + args.path, external: true }
        }
      })
    }
  },
  jsWalk = async (root_dir, cur_dir, out_li) => {
    const entry_li = await readdir(cur_dir, { withFileTypes: true })
    for (const entry of entry_li) {
      const full_path = join(cur_dir, entry.name)
      if (entry.isDirectory()) {
        await jsWalk(root_dir, full_path, out_li)
        continue
      }
      if (!entry.name.endsWith('.js')) continue
      out_li.push([
        full_path.slice(root_dir.length + 1).replaceAll('\\', '/'),
        full_path
      ])
    }
  }

export const BUNDLE_ENTRY = 0,
  BUNDLE_DIR = 1,
  BUNDLE_BYTES = 2,
  BUNDLE_GZIP = 3,
  BUNDLE_FILE_LI = 4,
  workerBuild = (entry, outdir, minify = true) =>
    Bun.build({
      entrypoints: [entry],
      outdir,
      target: 'node',
      format: 'esm',
      splitting: true,
      minify,
      conditions: ['workerd', 'worker'],
      metafile: !outdir,
      external: ['cloudflare:*', 'node:*'],
      plugins: [NODE_PREFIX_PLUGIN]
    }),
  workerBundle = async (
    worker_dir,
    entry_rel = 'src/index.js',
    out_dir = '.wrangler.dist'
  ) => {
    const dist_dir = join(worker_dir, out_dir)
    await rm(dist_dir, { recursive: true, force: true })
    const res = await workerBuild(join(worker_dir, entry_rel), dist_dir)
    if (!res.success) {
      const msg = res.logs.map((item) => String(item)).join('\n')
      throw new Error('Worker bundle failed:\n' + msg)
    }
    const found_li = []
    await jsWalk(dist_dir, dist_dir, found_li)
    found_li.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    let total_bytes = 0,
      total_gzip = 0
    const file_li = []
    for (const [rel, full_path] of found_li) {
      await chmod(full_path, 0o644)
      const buf = await readFile(full_path)
      total_bytes += buf.byteLength
      total_gzip += Bun.gzipSync(buf).byteLength
      file_li.push(rel)
    }
    return [
      out_dir + '/' + basename(entry_rel),
      out_dir,
      total_bytes,
      total_gzip,
      file_li
    ]
  }
