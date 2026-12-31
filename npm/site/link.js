#!/usr/bin/env -S bun
import { mkdir, readlink, realpath, symlink, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import managed from './index.js'

const [host, dir] = process.argv.slice(2)
if (!dir || !/^[a-z0-9.-]+$/.test(host))
  throw Error('Usage: bun npm/site/link.js example.com ../site/example')
managed(host)
const cwd = await realpath(dir),
  name = '.webc-dist.js',
  link = join(cwd, name),
  target = join(import.meta.dirname, '../../conf/s3dist/site'),
  file = join(target, host + '.js'),
  source =
    "import managed from '../../../npm/site/index.js'\n\nexport default managed('" +
    host +
    "')\n"
if (!Bun.spawnSync(['git', 'check-ignore', '-q', name], { cwd }).success)
  throw Error('Add /.webc-dist.js to the site .gitignore first')
await mkdir(target, { recursive: true })
if (!(await Bun.file(file).exists()))
  await writeFile(file, source, { flag: 'wx', mode: 0o600 })
else if ((await Bun.file(file).text()) !== source)
  throw Error('Site config already exists with different content')
const path = relative(cwd, file)
try {
  await symlink(path, link)
} catch (error) {
  if (error.code !== 'EEXIST' || (await readlink(link)) !== path) throw error
}
console.log(host, name, '→', path)
