import { expect, test } from 'bun:test'
import {
  chmod,
  mkdir,
  mkdtemp,
  readlink,
  rm,
  stat,
  symlink,
  utimes
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import read from '@1-/read'
import write from '@3-/write'
import { diskSyncPasses } from '../nix/lib/disk/rsync.js'

const sandbox = async (check) => {
    const dir = await mkdtemp(join(tmpdir(), 'nix-disk-rsync-')),
      from = (path) => join(dir, 'source', path),
      to = (path) => join(dir, 'target', path),
      sync = (path = '', del = false, mask = '022') =>
        diskSyncPasses(del)
          .map((flags) => {
            const { exitCode, stderr, stdout } = Bun.spawnSync([
              'sh',
              '-c',
              'umask "$1" && shift && exec rsync "$@"',
              'disk-sync',
              mask,
              ...flags,
              '--',
              from(path) + '/',
              to(path) + '/'
            ])
            expect(exitCode, stderr.toString()).toBe(0)
            return stdout.toString()
          })
          .join('')
    try {
      await check(from, to, sync)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
  mode = async (path) => (await stat(path)).mode & 0o7777,
  file = async (path, content, perm) => {
    write(path, content)
    await chmod(path, perm)
  }

for (const source of [0o700, 0o755]) {
  test(
    'preserves system modes when syncing a ' + source.toString(8) + ' checkout',
    async () => {
      await sandbox(async (from, to, sync) => {
        const dir_li = [
          ['', 0o755],
          ['etc', 0o755],
          ['opt', 0o755],
          ['opt/init', 0o750],
          ['root', 0o700]
        ]
        for (const [path, perm] of dir_li) {
          await mkdir(from(path))
          await mkdir(to(path))
          await chmod(from(path), source)
          await chmod(to(path), perm)
        }
        await file(from('root/private'), 'private', 0o600)
        await file(from('etc/restricted'), 'updated', source & 0o666)
        await file(to('etc/restricted'), 'old', 0o600)
        await file(from('opt/init/start'), '#!/bin/sh\n', source)
        await file(from('opt/init/upgrade'), 'upgrade', source)
        await file(to('opt/init/upgrade'), 'old', 0o600)
        await symlink('start', from('opt/init/link'))
        expect(sync()).toContain('opt/init/start')
        for (const [path, perm] of dir_li) {
          expect(await mode(to(path)), path).toBe(perm)
          await utimes(to(path), 123456, 123456)
        }
        expect(await mode(to('root/private'))).toBe(0o600)
        expect(await mode(to('etc/restricted'))).toBe(0o600)
        expect(await read(to('etc/restricted'))).toBe('updated')
        expect(await mode(to('opt/init/start'))).toBe(source)
        expect(await mode(to('opt/init/upgrade'))).toBe(0o700)
        expect(await readlink(to('opt/init/link'))).toBe('start')
        expect(sync()).toBe('')
        for (const [path, perm] of dir_li) {
          expect(await mode(to(path))).toBe(perm)
          expect((await stat(to(path))).mtimeMs).toBe(123456000)
        }
      })
    }
  )
}

test('respects the receiver umask, checks content and removes stale execute bits', async () => {
  await sandbox(async (from, to, sync) => {
    await file(from('config'), 'new', 0o644)
    await file(to('config'), 'old', 0o700)
    await file(from('tool'), '#!/bin/sh\n', 0o755)
    await utimes(from('config'), 999999, 999999)
    await utimes(to('config'), 999999, 999999)
    expect(sync('', false, '077')).toContain('config')
    expect(await read(to('config'))).toBe('new')
    expect(await mode(to('config'))).toBe(0o600)
    expect(await mode(to('tool'))).toBe(0o700)
    expect(sync('', false, '077')).toBe('')
  })
})

test('only deletes stale entries in the explicitly mirrored subtree', async () => {
  await sandbox(async (from, to, sync) => {
    await file(from('opt/init/run'), 'active', 0o700)
    await file(to('opt/init/stale'), 'old', 0o600)
    await file(to('opt/init.local/keep'), 'local', 0o600)
    await file(to('etc/keep'), 'system', 0o600)
    await chmod(to('opt/init'), 0o750)
    sync()
    expect(await read(to('opt/init/stale'))).toBe('old')
    expect(sync('opt/init', true)).toContain('stale')
    expect(await Bun.file(to('opt/init/stale')).exists()).toBe(false)
    expect(await mode(to('opt/init'))).toBe(0o750)
    expect(await read(to('opt/init.local/keep'))).toBe('local')
    expect(sync('opt/init', true)).toBe('')
    expect(sync()).toBe('')
    expect(await read(to('etc/keep'))).toBe('system')
  })
})
