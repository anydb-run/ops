#!/usr/bin/env bun
import staged from './staged.js'

const job_li = staged(process.argv.includes('--all'))
if (job_li.length) {
  const { default: unused } = await import('./scan.js')
  for (const [worker, files] of job_li) {
    for (const [path, line, name] of unused(worker, files)) {
      console.error(path + ':' + line + '  未使用的函数 ' + name)
      process.exitCode = 1
    }
  }
}
