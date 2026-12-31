import { lstatSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { BUNDLE_DIR, BUNDLE_ENTRY, BUNDLE_FILE_LI } from './bundle.js'
import { workerNameFromPath } from './worker.js'
import { DEFAULT_HD_BINDING } from '../db/pg/binding.js'

const BUNDLE_SCHEMA_VER = 1,
  bindingLiBuild = (cfg) => {
    const out_li = [],
      seen = new Set(),
      pushBinding = (binding, db_name, read_only = false) => {
        if (!binding || seen.has(binding)) return
        seen.add(binding)
        out_li.push({
          binding,
          db_name: db_name ?? binding.toLowerCase(),
          read_only: Boolean(read_only)
        })
      },
      hd_raw = cfg.hyperdrive
    if (hd_raw) {
      const hd_li = Array.isArray(hd_raw) ? hd_raw : [hd_raw]
      for (const item of hd_li) {
        if (typeof item === 'string') {
          pushBinding(DEFAULT_HD_BINDING, 'default', false)
        } else {
          const name = item.binding ?? DEFAULT_HD_BINDING
          pushBinding(name, item.db_name ?? item.name ?? name.toLowerCase())
        }
      }
    }
    const db_raw = cfg.db
    if (db_raw) {
      const db_li = Array.isArray(db_raw) ? db_raw : [db_raw]
      for (const item of db_li) {
        pushBinding(item.binding, item.db_name ?? item.name, item.read_only)
      }
    }
    return out_li
  },
  cronLiBuild = (cfg) => {
    if (!cfg.cron) return []
    return Array.isArray(cfg.cron) ? [...cfg.cron] : [cfg.cron]
  },
  bucketLiBuild = (cfg) => {
    const raw = cfg.bucket ?? cfg.r2_buckets
    if (!raw) return []
    const item_li = Array.isArray(raw) ? raw : [raw],
      out_li = [],
      seen = new Set()
    for (const item of item_li) {
      const binding = typeof item === 'string' ? item : item.binding
      if (!binding || seen.has(binding)) continue
      seen.add(binding)
      const prefix =
          typeof item === 'string'
            ? binding.toLowerCase()
            : (item.prefix ??
              item.bucket_name ??
              item.name ??
              binding.toLowerCase()),
        read_only =
          typeof item === 'string'
            ? false
            : Boolean(item.read_only ?? item.readOnly)
      out_li.push({ binding, prefix, read_only })
    }
    return out_li
  },
  crc32Hex = (buf) => (Bun.hash.crc32(buf) >>> 0).toString(16).padStart(8, '0')

const tokenFileRead = (filePath, label) => {
    const path = String(filePath ?? '').trim()
    if (!path) return ''
    const st = lstatSync(path)
    if (st.isSymbolicLink()) {
      throw new Error('Refusing symlink ' + label + ': ' + path)
    }
    if (!st.isFile()) {
      throw new Error('Refusing non-regular ' + label + ': ' + path)
    }
    if ((st.mode & 0o077) !== 0) {
      throw new Error(
        'Refusing insecure permissions on ' + label + ': expected 0600'
      )
    }
    const token = readFileSync(path, 'utf8').trim()
    if (!token || /[\r\n\0]/.test(token)) {
      throw new Error('Invalid or empty token in ' + label + ': ' + path)
    }
    return token
  },
  anydbDeployTokenResolve = (
    env = process.env,
    cli_token = '',
    cli_token_file = ''
  ) => {
    const token = String(cli_token || env?.ANYDB_API_TOKEN || '').trim()
    if (token) return token
    const file = String(
      cli_token_file || env?.ANYDB_API_TOKEN_FILE || ''
    ).trim()
    if (file)
      return tokenFileRead(
        file,
        cli_token_file ? '--anydb-token-file' : 'ANYDB_API_TOKEN_FILE'
      )
    throw new Error(
      'Missing AnyDB API token: set ANYDB_API_TOKEN or ANYDB_API_TOKEN_FILE (or pass --anydb-token or --anydb-token-file)'
    )
  },
  anydbBundleLoad = async (worker_dir, bundled) => {
    const dist_dir = join(worker_dir, bundled[BUNDLE_DIR]),
      chunk_map = new Map()
    for (const rel of bundled[BUNDLE_FILE_LI]) {
      const bytes = new Uint8Array(await readFile(join(dist_dir, rel)))
      chunk_map.set(rel, bytes)
    }
    return chunk_map
  },
  anydbManifestBuild = (rel_path, cfg, bundled, chunk_map, tenant_id = 0) => {
    const name = cfg.name ?? workerNameFromPath(rel_path),
      entry = basename(bundled[BUNDLE_ENTRY]),
      chunk_li = []
    for (const rel of bundled[BUNDLE_FILE_LI]) {
      const bytes = chunk_map.get(rel)
      if (!bytes) throw new Error('Missing bundled chunk bytes: ' + rel)
      chunk_li.push({
        path: rel,
        kind: 'esm',
        size: bytes.byteLength,
        crc32: crc32Hex(bytes)
      })
    }
    return {
      schema_ver: BUNDLE_SCHEMA_VER,
      tenant_id,
      name,
      entry,
      chunk_li,
      binding_li: bindingLiBuild(cfg),
      bucket_li: bucketLiBuild(cfg),
      cron_li: cronLiBuild(cfg),
      compat_date: cfg.compatibility_date ?? '2026-12-21',
      compat_flag_li: cfg.compatibility_flags
        ? [...cfg.compatibility_flags]
        : ['nodejs_compat'],
      etag: ''
    }
  },
  anydbWorkerDeploy = async ({
    endpoint,
    token,
    manifest,
    chunk_map,
    sql_li = [],
    fetchImpl = fetch
  }) => {
    const clean_endpoint = String(endpoint || '').trim()
    if (!clean_endpoint) throw new Error('Missing AnyDB deploy endpoint')
    const clean_token = String(token || '').trim()
    if (!clean_token) {
      throw new Error(
        'Missing AnyDB API token (ANYDB_API_TOKEN required; anonymous deploy is disabled)'
      )
    }
    const url = clean_endpoint.replace(/\/+$/, '') + '/api/v1/worker/deploy',
      chunk_li = []
    for (const [path, bytes] of chunk_map.entries()) {
      chunk_li.push({
        path,
        data_b64: Buffer.from(bytes).toString('base64')
      })
    }
    const headers = {
      'content-type': 'application/json',
      authorization: 'Bearer ' + clean_token
    }
    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        manifest,
        chunk_li,
        sql_li
      })
    })
    if (!res.ok) {
      const text = await res.text()
      throw new Error('AnyDB deploy failed (' + res.status + '): ' + text)
    }
    return await res.json()
  }

export {
  anydbBundleLoad,
  anydbDeployTokenResolve,
  anydbManifestBuild,
  anydbWorkerDeploy
}
