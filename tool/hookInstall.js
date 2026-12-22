#!/usr/bin/env bun
import { chmodSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '..'),
  HOOK_DIR = '.githooks',
  PRE_COMMIT_PATH = join(ROOT, HOOK_DIR, 'pre-commit')

if (existsSync(join(ROOT, '.git'))) {
  const { success } = Bun.spawnSync(
    ['git', 'config', 'core.hooksPath', HOOK_DIR],
    { cwd: ROOT, stdout: 'inherit', stderr: 'inherit' }
  )
  if (!success) {
    console.error('hookInstall: failed to set core.hooksPath')
    process.exit(1)
  }
  if (existsSync(PRE_COMMIT_PATH)) chmodSync(PRE_COMMIT_PATH, 0o755)
}
