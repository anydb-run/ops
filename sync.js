#!/usr/bin/env bun

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { exit } from 'node:process'
import $ from 'lib/zx.js'

$.verbose = 1

const ROOT = import.meta.dirname,
  REPO_LI = [
    ['ops', ROOT],
    ['conf', join(ROOT, 'conf')]
  ],
  COMMIT_MSG =
    '只处理当前仓库的未提交改动：先查看 git status 和 git diff，然后 git add -A，并用一条简洁、符合仓库现有风格的提交信息提交。不要 push，不要运行测试或部署，不要修改与本次改动无关的文件。完成后确认 git status 干净。'

const dirDirty = async (dir) =>
  (await $({ cwd: dir, quiet: true })`git status --porcelain`).stdout.trim()

let failed = false

for (const [name, dir] of REPO_LI) {
  console.log('==> ' + name)
  try {
    if (!existsSync(join(dir, '.git'))) {
      throw new Error('not a git repository: ' + dir)
    }
    if (await dirDirty(dir)) {
      console.log('==> ' + name + ': commit local changes via jcode')
      await $({ cwd: dir })`jcode run --no-update -C ${dir} ${COMMIT_MSG}`
      if (await dirDirty(dir)) {
        throw new Error('jcode left uncommitted changes')
      }
    }
    try {
      await $({ cwd: dir })`git pull --rebase --autostash`
    } catch (err) {
      await $({ cwd: dir, nothrow: true })`git rebase --abort`
      throw err
    }
    await $({ cwd: dir })`git push`
    console.log('==> ' + name + ' ok')
  } catch (err) {
    console.error('FAIL ' + name + ': ' + err.message)
    failed = true
  }
}

if (failed) exit(1)
