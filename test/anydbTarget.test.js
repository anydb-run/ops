import { expect, test } from 'bun:test'
import {
  copyFile,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises'
import { dirname, join } from 'node:path'
import read from '@1-/read'
import write from '@3-/write'

const ROOT = join(import.meta.dirname, '..'),
  copy = async (root, source, to = source) => {
    const dest = join(root, to)
    await mkdir(dirname(dest), { recursive: true })
    await copyFile(join(ROOT, source), dest)
  },
  fixture = async (root) => {
    for (const file of [
      'nix/anydb.js',
      'nix/lib/anydbOps.js',
      'nix/lib/anydbTarget.js',
      'nix/lib/anydbSwap.sh',
      'nix/lib/gen.js',
      'nix/lib/disk/plan.js',
      'nix/lib/hash.js',
      'nix/lib/host.js',
      'nix/lib/path.js'
    ])
      await copy(root, file)
    // Copy these modules so all transitive conf imports resolve to synthetic data.
    for (const file of [
      'lib/host/flat.js',
      'lib/async/mapLimit.js',
      'lib/net/easytier.js',
      'lib/net/sshMesh.js',
      'lib/nix/SOFT.js',
      'lib/nix/DISK.js'
    ])
      await copy(root, file, 'node_modules/' + file)
    const put = (file, text) => write(join(root, file), text)
    put(
      'conf/HOST.js',
      `
      const host = (name, ip, arch = 1) => [name, ip, 0, '', '', 0, '', arch, 1, 22]
      export default [
        host('a-test-01', '192.0.2.1'),
        host('a-test-02', '192.0.2.2'),
        host('worker', '192.0.2.3', 2),
        host('unknown', '192.0.2.4'),
        host('shared', '192.0.2.2'),
        host('arm', '192.0.2.5', 2),
        host('mail', '192.0.2.6')
      ]`
    )
    put(
      'conf/net/easytier.js',
      `
      export default ['', '', 0, 0, [[1, [
        ['a-test-01', '192.0.2.33', 1],
        ['a-test-02', '192.0.2.33', 1]
      ]]]]`
    )
    put(
      'conf/os/SYS.js',
      `
      export const DNS_V4_LI=[], DNS_V6_LI=[], LOCALE='', NTP_NTS_LI=[], TIMEZONE=''`
    )
    put(
      'conf/vps/mock.js',
      `
      import {
        SOFT_ANYDB_COMPACT,
        SOFT_ANYDB_MAIL,
        SOFT_ANYDB_SRV
      } from 'lib/nix/SOFT.js'
      export default [
        ...['a-test-01', 'a-test-02', 'shared', 'arm'].map(name =>
          ({ name, soft: [SOFT_ANYDB_SRV] })),
        { name: 'worker', soft: [SOFT_ANYDB_COMPACT] },
        { name: 'mail', soft: [SOFT_ANYDB_MAIL] }
      ]`
    )
    await symlink(join(root, 'conf'), join(root, 'node_modules/conf'))
    put(
      'nix/lib/ssh.js',
      `
      import { appendFileSync } from 'node:fs'
      const log = (op, host) => appendFileSync('calls', op + ' ' + host + '\\n')
      export const scpPut = async (_, host) => log('scp', host),
        sshBash = async (host, script) => {
          log('ssh', host)
          const bin = script.match(/^(bin='[^']*')$/m)?.[1],
            unit = script.match(/^(unit='[^']*')$/m)?.[1]
          if (bin || unit) {
            appendFileSync('env', [bin, unit].filter(Boolean).join(' ') + '\\n')
          }
          const op = script.match(/^stage='[^']+[.]stage[.]([0-9a-f-]+)'$/m)?.[1]
          return { exitCode: 0, stdout: op ? 'anydb-swap-ok ' + op : '', stderr: '' }
        }`
    )
    put(
      'mismatch.js',
      `
      import { anydbRollback } from './nix/lib/anydbOps.js'
      import { hostLiResolve } from './nix/lib/host.js'
      await anydbRollback(hostLiResolve(['a1']), {
        unit: 'anydbd', binName: 'anydb-compactd'
      })`
    )
    put(
      'mismatch-mail.js',
      `
      import { anydbRollback } from './nix/lib/anydbOps.js'
      import { hostLiResolve } from './nix/lib/host.js'
      await anydbRollback(hostLiResolve(['mail']), {
        unit: 'anydb-mail', binName: 'anydb-mail'
      })`
    )
    const elf = (machine) =>
      Buffer.from([127, 69, 76, 70, 2, 1, ...Array(12).fill(0), machine, 0])
    await writeFile(join(root, 'anydbd'), elf(62))
    await writeFile(join(root, 'anydb-compactd'), elf(183))
    await writeFile(join(root, 'release'), elf(62))
  },
  exercise = async (fn) => {
    const root = await mkdtemp(join(import.meta.dirname, '.anydb-target-')),
      calls = join(root, 'calls'),
      env_log = join(root, 'env'),
      run = async (arg_li, error = '', file = 'nix/anydb.js') => {
        write(calls, '')
        write(env_log, '')
        const proc = Bun.spawnSync(
            [
              process.execPath,
              '--no-env-file',
              '--no-install',
              file,
              ...arg_li
            ],
            { cwd: root, env: { PATH: '' } }
          ),
          trace = (await read(calls)).split('\n').filter(Boolean),
          stderr = proc.stderr.toString()
        if (error) {
          expect(trace, arg_li.join(' ')).toEqual([])
          expect(proc.exitCode).not.toBe(0)
          expect(stderr).toContain(error)
        } else {
          expect(proc.exitCode, stderr).toBe(0)
        }
        return trace
      },
      readEnv = async () => (await read(env_log)).split('\n').filter(Boolean)
    try {
      await fixture(root)
      await fn(run, readEnv)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }

test('rejects missing, repeated and incompatible mutation targets before any SSH or SCP', async () => {
  await exercise(async (run) => {
    for (const args of [
      ['push', 'release'],
      ['rollback'],
      ['debug', 'info'],
      ['expand-lv', '+1G', '--yes']
    ]) {
      await run(args, 'require explicit hosts')
      await run([...args, 'a1', 'a-test-01'], 'Duplicate AnyDB host')
      await run([...args, 'a1', 'worker'], 'AnyDB role mismatch')
    }
    await run(['debug', 'off', ''], 'require explicit hosts')
    await run(['rollback', 'a1', '192.0.2.1'], 'Duplicate AnyDB host')
    await run(['rollback', 'a2', 'shared'], 'Duplicate AnyDB host')
    await run(['push', 'release', 'a1', 'a2', '--mesh'], 'Duplicate AnyDB host')
    await run(['rollback', 'a1', 'missing'], 'Unknown host')
    await run(['rollback', 'a1', 'unknown'], 'AnyDB role mismatch')
    await run(['push', 'release', 'a1', 'arm'], 'ELF arch mismatch')
    await run(
      ['rollback', 'a1', '--unit', 'unrelated'],
      'Unsupported AnyDB unit'
    )
    await run(['push', 'anydb-compactd', 'arm'], 'binary and unit do not match')
    await run(
      ['push', 'anydbd', 'worker', '--unit', 'anydb-compactd'],
      'binary and unit do not match'
    )
    await run(
      ['expand-lv', '10G', 'worker', '--unit', 'anydb-compactd', '--yes'],
      'Unsupported AnyDB unit'
    )
    await run(
      ['push', 'anydb-compactd', 'mail', '--unit', 'anydb-mail'],
      'binary and unit do not match'
    )
    await run(
      ['push', './anydbd', 'a1', '--unit', 'anydb-mail'],
      'AnyDB role mismatch'
    )
    await run(
      ['push', './anydbd', 'worker', '--unit', 'anydb-mail'],
      'AnyDB role mismatch'
    )
    await run(
      ['expand-lv', '10G', 'mail', '--unit', 'anydb-mail', '--yes'],
      'Unsupported AnyDB unit'
    )
    await run([], 'binary and unit do not match', 'mismatch.js')
    await run([], 'binary and unit do not match', 'mismatch-mail.js')
  })
})

test('preserves ordered releases, custom file names, compact service and read-only inventory', async () => {
  await exercise(async (run, readEnv) => {
    const push = (ip) => ['ssh ' + ip, 'scp ' + ip, 'ssh ' + ip]
    expect(await run(['push', './anydbd', 'a2', 'a1'])).toEqual([
      ...push('192.0.2.2'),
      ...push('192.0.2.1')
    ])
    expect(await run(['push', 'release', 'a1', '--no-reload'])).toEqual(
      push('192.0.2.1')
    )
    expect(
      await run([
        'push',
        'anydb-compactd',
        'worker',
        '--unit',
        'anydb-compactd.service'
      ])
    ).toEqual(push('192.0.2.3'))
    expect(
      await run(['rollback', 'worker', '--unit', 'anydb-compactd'])
    ).toHaveLength(2)
    expect(
      await run(['push', './anydbd', 'mail', '--unit', 'anydb-mail'])
    ).toEqual(push('192.0.2.6'))
    expect(await readEnv()).toEqual(["bin='/opt/bin/anydbd' unit='anydb-mail'"])
    expect(
      await run(['push', 'release', 'mail', '--unit', 'anydb-mail'])
    ).toEqual(push('192.0.2.6'))
    expect(await readEnv()).toEqual(["bin='/opt/bin/anydbd' unit='anydb-mail'"])
    expect(
      await run(['rollback', 'mail', '--unit', 'anydb-mail'])
    ).toHaveLength(2)
    expect(await readEnv()).toEqual(["bin='/opt/bin/anydbd' unit='anydb-mail'"])
    expect(
      await run(['debug', 'info', 'mail', '--unit', 'anydb-mail'])
    ).toEqual(['ssh 192.0.2.6'])
    expect(await run(['debug', 'off', 'a1', '--mesh'])).toEqual([
      'ssh 192.0.2.33'
    ])
    expect(await run(['expand-lv', '+1G', 'a1', '--yes'])).toEqual([
      'ssh 192.0.2.1'
    ])
    expect(await run(['logs'])).toHaveLength(7)
    expect(await run(['status'])).toHaveLength(7)
  })
})
