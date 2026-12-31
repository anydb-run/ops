import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import {
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  symlink,
  writeFile
} from 'node:fs/promises'
import { dirname, join } from 'node:path'
import read from '@1-/read'
import write from '@3-/write'
import mock_ssh from './anydbSwapMock.js.fixture' with { type: 'text' }

const ROOT = join(import.meta.dirname, '..'),
  BASH = Bun.which('bash') ?? 'bash',
  TEST_PATH = `${dirname(BASH)}:/usr/bin:/bin:/sbin`,
  ELF = Buffer.from([127, 69, 76, 70, 2, 1, ...Array(12).fill(0), 62, 0]),
  fixtureNode = async (node, active, installed, prev, initial_state = '') => {
    const bin = join(node, 'opt/bin/anydbd')
    await mkdir(join(node, 'proc/721'), { recursive: true })
    write(
      join(node, 'state'),
      initial_state || (active ? 'active' : 'inactive')
    )
    write(join(node, 'calls'), '')
    write(join(node, 'opt/bin/anydb-compactd'), 'compact')
    await link(join(node, 'opt/bin/anydb-compactd'), join(node, 'proc/compact'))
    if (installed) write(bin, 'old')
    if (prev) write(bin + '.prev', 'previous')
    if (active) await link(bin, join(node, 'proc/721/exe'))
  },
  fixture = async (root, active, installed, prev, initial_state = '') => {
    const lib = join(root, 'lib'),
      node = join(root, 'first')
    await mkdir(lib)
    await mkdir(join(root, 'node_modules'))
    await symlink(join(ROOT, 'lib'), join(root, 'node_modules/lib'))
    await copyFile(join(ROOT, 'nix/anydb.js'), join(root, 'anydb.js'))
    for (const file of [
      'anydbOps.js',
      'anydbTarget.js',
      'hash.js',
      'anydbSwap.sh'
    ]) {
      await copyFile(join(ROOT, 'nix/lib', file), join(lib, file))
    }
    // Freeze bash's wall-clock SECONDS so only the mocked sleep() advances virtual time.
    if (!mock_ssh.includes('up_at=0')) {
      throw Error('Unexpected anydbSwapMock fixture: missing up_at=0')
    }
    write(
      join(lib, 'ssh.js'),
      mock_ssh.replace('up_at=0', 'unset SECONDS; SECONDS=0; up_at=0')
    )
    write(
      join(lib, 'gen.js'),
      `export const VPS_SOFT = 0, vpsConfMapLoad = async () =>
      new Map(['first', 'second'].map(name => [name, [['anydb/srv']]]))`
    )
    write(
      join(lib, 'host.js'),
      `export const hostMeshIp = () => '',
      hostLiResolve = li => li.map(name => [name, name, 0, '', '', 0, '', 1, 1, 22])`
    )
    await writeFile(join(root, 'release'), ELF)
    await fixtureNode(node, active, installed, prev, initial_state)
  },
  invoke = (root, mode, cmd_li, arg_li, next) =>
    Bun.spawnSync(
      [
        process.execPath,
        '--no-env-file',
        'anydb.js',
        ...cmd_li,
        'first',
        ...(next ? ['second'] : []),
        '--health-url',
        'https://example.invalid/health',
        ...arg_li
      ],
      { cwd: root, env: { PATH: TEST_PATH, SIMULATE: mode } }
    ),
  calls_raw = async (node) =>
    (await read(join(node, 'calls'))).trim().split('\n').filter(Boolean),
  // Retried probes repeat the health line, so collapse those duplicates only.
  calls_li = async (node) => {
    const out = []
    for (const item of await calls_raw(node)) {
      if (item === 'health' && out.at(-1) === 'health') continue
      out.push(item)
    }
    return out
  },
  health_count = async (node) =>
    (await calls_raw(node)).filter((item) => item === 'health').length,
  exercise = async (
    mode,
    active,
    installed,
    prev,
    expected,
    calls,
    arg_li = [],
    initial_state = '',
    extra_li = []
  ) => {
    const root = await mkdtemp(join(import.meta.dirname, '.swap-')),
      node = join(root, 'first'),
      bin = join(node, 'opt/bin/anydbd'),
      push = !mode.startsWith('rollback')
    try {
      await fixture(root, active, installed, prev, initial_state)
      const prev_ino = prev ? (await stat(bin + '.prev')).ino : 0,
        compact = join(node, 'opt/bin/anydb-compactd'),
        compact_ino = (await stat(compact)).ino
      if (mode) write(join(node, mode.replace('rollback-', '')), '')
      for (const [name, value] of extra_li) write(join(node, name), value)
      const missing = mode === 'lost_receipt' || mode === 'wrong_receipt',
        proc = invoke(
          root,
          mode,
          push ? ['push', 'release'] : ['rollback'],
          arg_li,
          !expected || missing
        )
      expect(proc.exitCode === 0, proc.stderr.toString()).toBe(
        Boolean(expected) && !missing
      )
      expect(existsSync(join(root, 'second'))).toBe(false)
      expect(await calls_li(node)).toEqual(calls)
      const running = active || (expected && !arg_li.includes('--no-reload')),
        executable = join(node, 'proc/721/exe'),
        expected_state = running
          ? 'active'
          : !expected && !calls.includes('stop') && initial_state
            ? initial_state
            : 'inactive'
      expect((await read(join(node, 'state'))).trim()).toBe(expected_state)
      expect(existsSync(executable)).toBe(Boolean(running))
      if (running) {
        expect(await read(executable)).toBe(
          expected && !arg_li.includes('--no-reload') ? expected : 'old'
        )
      }
      expect(existsSync(bin)).toBe(Boolean(installed || expected))
      if (installed || expected) expect(await read(bin)).toBe(expected || 'old')
      expect(existsSync(bin + '.prev')).toBe(
        Boolean(prev || (installed && expected))
      )
      if (prev || (installed && expected)) {
        expect(await read(bin + '.prev')).toBe(
          installed && expected ? 'old' : 'previous'
        )
        if (prev && !(installed && expected)) {
          expect((await stat(bin + '.prev')).ino).toBe(prev_ino)
        }
      }
      expect(await read(join(node, 'proc/compact'))).toBe('compact')
      expect(await read(compact)).toBe('compact')
      expect((await stat(compact)).ino).toBe(compact_ino)
      expect((await stat(join(node, 'proc/compact'))).ino).toBe(compact_ino)
      expect(
        (await readdir(join(node, 'opt/bin'))).filter((name) =>
          name.includes('.stage.')
        )
      ).toEqual([])
      return await health_count(node)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }

test('first install failure removes the binary and leaves the service stopped', async () => {
  await exercise('fail_once', false, false, false, '', ['start', 'stop'])
  await exercise('unhealthy', false, false, false, '', [
    'start',
    'health',
    'stop'
  ])
  await exercise('stale_once', false, false, false, '', ['start', 'stop'])
  await exercise('corrupt', false, false, false, '', [])
  await exercise('upload', false, false, false, '', [])
  await exercise('truncated', false, false, false, '', ['stop'])
  await exercise('truncated_commit', false, false, false, '', [
    'start',
    'health',
    'stop'
  ])
  await exercise(
    'fail_once',
    false,
    false,
    false,
    '',
    ['start', 'stop'],
    [],
    'failed'
  )
  await exercise(
    'unhealthy',
    false,
    false,
    false,
    '',
    ['start', 'health', 'stop'],
    [],
    'failed'
  )
  // A stale rollback point from an earlier installation must remain recoverable.
  await exercise('fail_once', false, false, true, '', ['start', 'stop'])
  await exercise('unhealthy', false, false, true, '', [
    'start',
    'health',
    'stop'
  ])
  await exercise('corrupt', false, false, true, '', [])
})
test('stopped existing service restores binary, stopped state and .prev on failure', async () => {
  await exercise('fail_once', false, true, true, '', ['start', 'stop'])
  await exercise('fail_once', false, true, false, '', ['start', 'stop'])
  await exercise('unhealthy', false, true, true, '', [
    'start',
    'health',
    'stop'
  ])
  await exercise('unhealthy', false, true, false, '', [
    'start',
    'health',
    'stop'
  ])
  await exercise('stale_once', false, true, true, '', ['start', 'stop'])
  await exercise('corrupt', false, true, true, '', [])
  await exercise('corrupt', false, true, false, '', [])
  await exercise('publish_fail', false, true, true, '', [
    'start',
    'health',
    'stop'
  ])
  await exercise('truncated', false, true, true, '', ['stop'])
  await exercise('truncated_commit', false, true, true, '', [
    'start',
    'health',
    'stop'
  ])
  await exercise(
    'fail_once',
    false,
    true,
    true,
    '',
    ['start', 'stop'],
    [],
    'failed'
  )
  await exercise('corrupt', false, true, true, '', [], [], 'failed')
  await exercise('', false, true, true, ELF.toString(), ['start', 'health'])
  await exercise('', false, true, false, ELF.toString(), ['start', 'health'])
  await exercise(
    'no_reload',
    false,
    true,
    true,
    ELF.toString(),
    [],
    ['--no-reload']
  )
})
test('failed upgrade restores the old inode, prior service state and rollback point', async () => {
  await exercise('fail_once', true, true, true, '', ['restart', 'restart'])
  await exercise('fail_once', true, true, false, '', ['restart', 'restart'])
  await exercise('unhealthy', true, true, true, '', [
    'restart',
    'health',
    'restart'
  ])
  await exercise('unhealthy', true, true, false, '', [
    'restart',
    'health',
    'restart'
  ])
  await exercise('stale_once', true, true, true, '', ['restart', 'restart'])
  await exercise('publish_fail', true, true, true, '', [
    'restart',
    'health',
    'restart'
  ])
  await exercise('truncated', true, true, true, '', ['restart'])
  await exercise('', true, true, false, ELF.toString(), ['restart', 'health'])
})
test('bad upload, checksum or lock fails before service mutation', async () => {
  for (const mode of ['upload', 'corrupt', 'busy']) {
    await exercise(mode, true, true, true, '', [])
  }
  await exercise('corrupt', true, true, false, '', [])
})
test('success rotates the previous version only after checks and supports --no-reload', async () => {
  await exercise('', true, true, true, ELF.toString(), ['restart', 'health'])
  await exercise('', false, false, false, ELF.toString(), ['start', 'health'])
  await exercise(
    'no_reload',
    true,
    true,
    true,
    ELF.toString(),
    [],
    ['--no-reload']
  )
  await exercise(
    'no_reload',
    false,
    false,
    false,
    ELF.toString(),
    [],
    ['--no-reload']
  )
})
test('manual rollback recovers from failure and rejects a missing rollback point', async () => {
  await exercise('rollback-unhealthy', true, true, true, '', [
    'restart',
    'health',
    'restart'
  ])
  await exercise('rollback-unhealthy', false, true, true, '', [
    'start',
    'health',
    'stop'
  ])
  await exercise('rollback', false, true, false, '', [])
  await exercise('rollback', false, false, false, '', [])
  await exercise('rollback', true, true, true, 'previous', [
    'restart',
    'health'
  ])
  await exercise('rollback', false, true, true, 'previous', ['start', 'health'])
  await exercise('rollback', false, false, true, 'previous', [
    'start',
    'health'
  ])
})

test('sequential rollout updates healthy nodes and stops on second-host failure', async () => {
  const root = await mkdtemp(join(import.meta.dirname, '.swap-')),
    first = join(root, 'first'),
    second = join(root, 'second'),
    first_bin = join(first, 'opt/bin/anydbd'),
    second_bin = join(second, 'opt/bin/anydbd')
  try {
    await fixture(root, true, true, true)
    await fixtureNode(second, false, false, false)
    const ok = invoke(root, '', ['push', 'release'], [], true)
    expect(ok.exitCode === 0, ok.stderr.toString()).toBe(true)
    expect(await read(first_bin)).toBe(ELF.toString())
    expect(await read(first_bin + '.prev')).toBe('old')
    expect((await read(join(first, 'state'))).trim()).toBe('active')
    expect(await read(second_bin)).toBe(ELF.toString())
    expect(existsSync(second_bin + '.prev')).toBe(false)
    expect((await read(join(second, 'state'))).trim()).toBe('active')
    expect(await read(join(second, 'proc/721/exe'))).toBe(ELF.toString())
  } finally {
    await rm(root, { recursive: true, force: true })
  }

  const root2 = await mkdtemp(join(import.meta.dirname, '.swap-')),
    n1 = join(root2, 'first'),
    n2 = join(root2, 'second'),
    b1 = join(n1, 'opt/bin/anydbd'),
    b2 = join(n2, 'opt/bin/anydbd')
  try {
    await fixture(root2, true, true, true)
    await fixtureNode(n2, false, true, true)
    const prev2_ino = (await stat(b2 + '.prev')).ino
    write(join(n2, 'unhealthy'), '')
    const fail = invoke(root2, '', ['push', 'release'], [], true)
    expect(fail.exitCode).not.toBe(0)
    expect(await read(b1)).toBe(ELF.toString())
    expect(await read(b1 + '.prev')).toBe('old')
    expect((await read(join(n1, 'state'))).trim()).toBe('active')
    expect(await read(b2)).toBe('old')
    expect(await read(b2 + '.prev')).toBe('previous')
    expect((await stat(b2 + '.prev')).ino).toBe(prev2_ino)
    expect((await read(join(n2, 'state'))).trim()).toBe('inactive')
    expect(existsSync(join(n2, 'proc/721/exe'))).toBe(false)
    expect(await calls_li(n2)).toEqual(['start', 'health', 'stop'])
    expect(await read(join(n2, 'proc/compact'))).toBe('compact')
  } finally {
    await rm(root2, { recursive: true, force: true })
  }
})

test('rollout failure stops before later nodes are written', async () => {
  const rollout = async (fail_at) => {
    const root = await mkdtemp(join(import.meta.dirname, '.swap-')),
      name_li = ['first', 'second', 'third'],
      node = (name) => join(root, name),
      bin = (name) => join(node(name), 'opt/bin/anydbd'),
      fail_idx = name_li.indexOf(fail_at),
      mode = fail_idx === 0 ? 'fail_once' : 'unhealthy'
    try {
      await fixture(root, true, true, true)
      for (const name of name_li.slice(1)) {
        await fixtureNode(node(name), false, true, true)
      }
      const compact_ino = new Map(
        await Promise.all(
          name_li.map(async (name) => [
            name,
            (await stat(join(node(name), 'opt/bin/anydb-compactd'))).ino
          ])
        )
      )
      write(join(node(fail_at), mode), '')
      const proc = invoke(root, '', ['push', 'release'], [], true)
      expect(proc.exitCode).not.toBe(0)
      for (const [idx, name] of name_li.entries()) {
        expect(
          (await stat(join(node(name), 'opt/bin/anydb-compactd'))).ino
        ).toBe(compact_ino.get(name))
        expect(await read(join(node(name), 'proc/compact'))).toBe('compact')
        expect(
          (await readdir(join(node(name), 'opt/bin'))).filter((file) =>
            file.includes('.stage.')
          )
        ).toEqual([])
        if (idx > fail_idx) {
          // Later nodes must not even open the swap lock.
          expect(existsSync(join(node(name), 'opt/bin/anydbd.lock'))).toBe(
            false
          )
          expect(await read(join(node(name), 'calls'))).toBe('')
          expect((await read(join(node(name), 'state'))).trim()).toBe(
            'inactive'
          )
          expect(await read(bin(name))).toBe('old')
          expect(await read(bin(name) + '.prev')).toBe('previous')
          expect(existsSync(join(node(name), 'proc/721/exe'))).toBe(false)
          continue
        }
        if (idx < fail_idx) {
          expect(await read(bin(name))).toBe(ELF.toString())
          expect(await read(bin(name) + '.prev')).toBe('old')
          expect((await read(join(node(name), 'state'))).trim()).toBe('active')
          expect(await read(join(node(name), 'proc/721/exe'))).toBe(
            ELF.toString()
          )
          continue
        }
        const fail_active = fail_idx === 0,
          live = join(node(name), 'proc/721/exe')
        expect(await read(bin(name))).toBe('old')
        expect(await read(bin(name) + '.prev')).toBe('previous')
        expect((await read(join(node(name), 'state'))).trim()).toBe(
          fail_active ? 'active' : 'inactive'
        )
        expect(await calls_li(node(name))).toEqual(
          fail_active ? ['restart', 'restart'] : ['start', 'health', 'stop']
        )
        expect(existsSync(live)).toBe(fail_active)
        if (fail_active) expect(await read(live)).toBe('old')
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
  await rollout('first')
  await rollout('second')
})

test('failed rollback stops before later nodes are written', async () => {
  const root = await mkdtemp(join(import.meta.dirname, '.swap-')),
    first = join(root, 'first'),
    second = join(root, 'second'),
    bin = (node) => join(node, 'opt/bin/anydbd')
  try {
    await fixture(root, true, true, true)
    await fixtureNode(second, true, true, true)
    const prev_ino = (await stat(bin(second) + '.prev')).ino
    write(join(first, 'unhealthy'), '')
    const proc = invoke(root, '', ['rollback'], [], true)
    expect(proc.exitCode).not.toBe(0)
    expect(await read(bin(first))).toBe('old')
    expect(await read(bin(first) + '.prev')).toBe('previous')
    expect((await read(join(first, 'state'))).trim()).toBe('active')
    expect(await calls_li(first)).toEqual(['restart', 'health', 'restart'])
    expect(existsSync(join(second, 'opt/bin/anydbd.lock'))).toBe(false)
    expect(await read(join(second, 'calls'))).toBe('')
    expect((await read(join(second, 'state'))).trim()).toBe('active')
    expect(await read(bin(second))).toBe('old')
    expect((await stat(bin(second) + '.prev')).ino).toBe(prev_ino)
    expect(await read(join(second, 'proc/721/exe'))).toBe('old')
    expect(await read(join(second, 'proc/compact'))).toBe('compact')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a pending disk update can only be cancelled against the live inode', async () => {
  const root = await mkdtemp(join(import.meta.dirname, '.swap-')),
    node = join(root, 'first'),
    bin = join(node, 'opt/bin/anydbd'),
    live = join(node, 'proc/721/exe'),
    prev = bin + '.prev',
    run = (cmd_li, ok, arg_li = []) => {
      const proc = invoke(root, '', cmd_li, arg_li, !ok)
      expect(proc.exitCode === 0, proc.stderr.toString()).toBe(ok)
      expect(existsSync(join(root, 'second'))).toBe(false)
    },
    push = ['push', 'release'],
    rollback = ['rollback']
  try {
    await fixture(root, true, true, true)
    const inode = (await stat(live)).ino
    run(push, true, ['--no-reload'])
    const pending = (await stat(bin)).ino
    expect(pending).not.toBe(inode)
    run(push, false)
    run(push, false, ['--no-reload'])
    expect((await stat(bin)).ino).toBe(pending)
    expect((await stat(prev)).ino).toBe(inode)
    expect((await stat(live)).ino).toBe(inode)
    await rm(prev)
    write(prev, 'old')
    run(rollback, false)
    expect(await read(join(node, 'calls'))).toBe('')
    await rm(prev)
    await link(live, prev)
    write(join(node, 'unhealthy'), '')
    run(rollback, false)
    expect((await stat(bin)).ino).toBe(pending)
    expect((await stat(prev)).ino).toBe(inode)
    expect(await health_count(node)).toBeGreaterThan(1)
    await rm(join(node, 'unhealthy'))
    const probed = await health_count(node)
    run(rollback, true)
    expect((await stat(bin)).ino).toBe(inode)
    expect((await stat(live)).ino).toBe(inode)
    expect(existsSync(prev)).toBe(false)
    expect(await health_count(node)).toBe(probed + 1)
    run(push, true)
    expect((await stat(prev)).ino).toBe(inode)
    expect((await stat(live)).ino).toBe((await stat(bin)).ino)
    expect(await read(join(node, 'proc/compact'))).toBe('compact')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('truncation restores uncommitted state and missing receipts stop the rollout', async () => {
  await exercise('truncated_early', true, true, true, '', [])
  await exercise('truncated_commit', true, true, true, '', [
    'restart',
    'health',
    'restart'
  ])
  for (const mode of ['lost_receipt', 'wrong_receipt']) {
    await exercise(mode, true, true, true, ELF.toString(), [
      'restart',
      'health'
    ])
  }
})

test('health probe retries within one budget and stops when the process crashes', async () => {
  // The port binds two simulated seconds after the restart.
  expect(
    await exercise(
      '',
      true,
      true,
      true,
      ELF.toString(),
      ['restart', 'health'],
      [],
      '',
      [['delay', '2']]
    )
  ).toBe(3)
  // A permanent 503 spends the shared budget once and still rolls back.
  const down = await exercise('unhealthy', true, true, true, '', [
    'restart',
    'health',
    'restart'
  ])
  expect(down).toBeGreaterThan(1)
  expect(down).toBeLessThan(100)
  // A process that dies after the first probe ends the wait immediately.
  expect(
    await exercise('crash_probe', false, false, false, '', [
      'start',
      'health',
      'stop'
    ])
  ).toBe(1)
})
