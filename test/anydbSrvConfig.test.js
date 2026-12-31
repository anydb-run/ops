import { expect, test } from 'bun:test'
import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  readlink,
  readdir,
  rm,
  stat,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import launch from '../nix/soft/anydb/srv-start.sh' with { type: 'text' }
import verifier from '../nix/soft/anydb/srv-config.sh' with { type: 'text' }
import { sha256Hex } from '../nix/lib/hash.js'
import {
  srvConfigScript,
  srvLauncherCheck,
  srvSwitchCheck,
  syncSrvConfig
} from '../nix/lib/anydbSrvConfig.js'
import { defaultRestartUnits } from '../nix/lib/sync.js'

const config = (id) =>
    ['node', 'obj', 'pg', 's3', 'worker', 'cron', 'compact', 'valkey'].map(
      (name) => [name + '.nt', 'id: ' + id + '\nname: ' + name + '\n']
    ),
  legacyConfig = (id) => config(id).filter(([name]) => name !== 'valkey.nt'),
  legacyVersion = (entries) =>
    'srv-' +
    sha256Hex(
      entries.map(([name, text]) => sha256Hex(text) + '  ' + name).join('\n')
    ),
  writeRevision = async (dir, version, entries) => {
    const path = join(dir, version)
    await mkdir(path)
    await chmod(path, 0o750)
    for (const [name, text] of entries) {
      await writeFile(join(path, name), text)
      await chmod(join(path, name), 0o640)
    }
    await symlink(version, join(dir, 'srv'))
    return path
  },
  read = (path) => readFile(path, 'utf8'),
  install = async (dir, option = '--conf-dir', exit = 0) => {
    const path = join(dir, 'anydbd')
    await writeFile(
      path,
      '#!/bin/sh\n[ "$#" = 1 ] && [ "$1" = --help ] || exit 99\necho "  ' +
        option +
        ' <dir>"\nexit ' +
        exit +
        '\n'
    )
    await chmod(path, 0o755)
  },
  sandbox = async (check) => {
    const dir = await mkdtemp(join(tmpdir(), 'srv-config-'))
    await chmod(dir, 0o750)
    const run = async (script, fail = '') => {
      const body = script
        .replaceAll('/etc/anydb', '"$PWD"')
        .replace('exec /opt/bin/anydbd', 'echo')
        .replaceAll('/opt/bin/anydbd', './anydbd')
      if (body.includes('/etc/anydb') || body.includes('/opt/bin/anydbd'))
        throw Error('unisolated remote path')
      const mv = Bun.which('gmv') || Bun.which('mv')
      const child = Bun.spawn(
        [
          'bash',
          '-c',
          [
            'systemctl() {',
            '  if [[ "$*" == "cat anydbd.service" ]]; then cat "$PWD/anydbd.service"; return; fi',
            '  [[ "$*" == "show --property=LoadState,ActiveState anydbd.service" ]] || return 80',
            '  case "$FAIL" in',
            '    absent) echo LoadState=not-found; echo ActiveState=inactive ;;',
            '    offline) echo LoadState=loaded; echo ActiveState=inactive ;;',
            '    broken) echo LoadState=loaded; echo ActiveState=inactive; return 1 ;;',
            '    partial) echo ActiveState=inactive ;;',
            '    moving) echo LoadState=loaded; echo ActiveState=activating ;;',
            '    *) echo LoadState=loaded; echo ActiveState=active ;;',
            '  esac',
            '}',
            'runuser() {',
            '  [[ "$*" == "-u anydb -g anydb -- env -i PATH=/run/current-system/sw/bin:/opt/bin bash -s" ]] || return 81',
            '  [[ $FAIL != unreadable ]] || return 82',
            '  ( source /dev/stdin )',
            '}',
            'timeout() { "$TIMEOUT" "$@"; }',
            'flock() { [[ $1 == -n && $2 == 9 ]]; }',
            'stat() { printf "root:anydb:%s\\n" "$("$STAT" -c %a "$3")"; }',
            'chown() { [[ $1 == root:anydb ]]; }',
            'mv() { if [[ $1 == -Tf && $FAIL == link ]]; then return 1; fi; "$MOVE" "$@"; }',
            body
          ].join('\n')
        ],
        {
          cwd: dir,
          env: {
            PATH: process.env.PATH,
            MOVE: mv,
            TIMEOUT: Bun.which('gtimeout') || Bun.which('timeout'),
            STAT: Bun.which('gstat') || Bun.which('stat'),
            FAIL: fail
          },
          stdout: 'pipe',
          stderr: 'pipe'
        }
      )
      const exit = await child.exited
      if (exit) throw Error('config script failed ' + exit)
      return { stdout: await new Response(child.stdout).text() }
    }
    try {
      await check(await realpath(dir), run)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

test('replaces all role files together and keeps the previous revision and compactor', async () => {
  await sandbox(async (dir, run) => {
    const pointer = join(dir, 'srv')
    for (const name of ['node.nt', 'srv.nt'])
      await writeFile(join(dir, name), 'original')
    expect(await syncSrvConfig(config(1), run)).toHaveLength(8)
    const first = await readlink(pointer)
    expect(await syncSrvConfig(config(1).reverse(), run)).toEqual([])
    await expect(
      syncSrvConfig(config(2), (script) => run(script, 'link'))
    ).rejects.toThrow()
    expect(await readlink(pointer)).toBe(first)
    expect(await syncSrvConfig(config(2), run)).toHaveLength(8)
    expect(await readlink(pointer)).not.toBe(first)
    expect((await stat(pointer)).mode & 0o777).toBe(0o750)
    for (const [name, text] of config(2)) {
      expect(await read(join(pointer, name))).toBe(text)
      expect((await stat(join(pointer, name))).mode & 0o777).toBe(0o640)
      expect(await read(join(dir, first, name))).toContain('id: 1')
    }
    expect(await syncSrvConfig(config(1), run)).toHaveLength(8)
    expect(await readlink(pointer)).toBe(first)
    for (const name of ['node.nt', 'srv.nt'])
      expect(await read(join(dir, name))).toBe('original')
    expect(
      (await readdir(dir)).some((name) => name.startsWith('.srv-config.'))
    ).toBe(false)
  })
})

test('refuses missing or unexpected roles, truncated acknowledgements and modified content', async () => {
  const list = config(1)
  for (const invalid of [
    list.slice(1),
    list.concat([list[0]]),
    [...list.slice(1), ['../srv.nt', 'bad']]
  ])
    expect(() => srvConfigScript(invalid)).toThrow()
  await expect(
    syncSrvConfig(list, async () => ({ stdout: '' }))
  ).rejects.toThrow()
  await sandbox(async (dir, run) => {
    await syncSrvConfig(list, run)
    const root = join(dir, 'srv')
    await writeFile(join(root, 'pg.nt'), 'override')
    await expect(syncSrvConfig(list, run)).rejects.toThrow()
    expect(await read(join(root, 'pg.nt'))).toBe('override')
    await expect(syncSrvConfig(config(2), run)).rejects.toThrow()
    await writeFile(join(root, 'pg.nt'), list[2][1])
    await chmod(join(root, 'pg.nt'), 0o600)
    await expect(syncSrvConfig(config(2), run)).rejects.toThrow()
    await chmod(join(root, 'pg.nt'), 0o640)
    expect(await syncSrvConfig(list, run)).toEqual([])
    await writeFile(join(root, 'mail.nt'), 'unexpected')
    await expect(syncSrvConfig(list, run)).rejects.toThrow()
  })
})

test('refuses unrelated config directories and foreign symlinks', async () => {
  for (const isLink of [true, false])
    await sandbox(async (dir, run) => {
      const root = join(dir, 'srv')
      if (isLink) await symlink('old', root)
      else await mkdir(root)
      await expect(syncSrvConfig(config(1), run)).rejects.toThrow()
      if (isLink) expect(await readlink(root)).toBe('old')
      else expect(await readdir(root)).toEqual([])
    })
})

test('migrates a legacy seven-role directory to the eight-role manifest atomically', async () => {
  await sandbox(async (dir, run) => {
    const entries = legacyConfig(1),
      version = legacyVersion(entries),
      old = await writeRevision(dir, version, entries)
    await install(dir)
    await expect(run(srvSwitchCheck, 'active')).rejects.toThrow()
    expect(await syncSrvConfig(config(2), run)).toHaveLength(8)
    const next = await readlink(join(dir, 'srv'))
    expect(next).not.toBe(version)
    expect(await read(join(dir, next, 'valkey.nt'))).toBe(
      new Map(config(2)).get('valkey.nt')
    )
    expect(await read(join(old, 'pg.nt'))).toContain('id: 1')
    expect(await syncSrvConfig(config(2), run)).toEqual([])
    expect(await readlink(join(dir, 'srv'))).toBe(next)
    expect((await readdir(old)).sort()).toEqual(
      entries.map(([name]) => name).sort()
    )
  })
})

test('refuses legacy directories with a wrong digest or mode', async () => {
  for (const bad of ['digest', 'mode'])
    await sandbox(async (dir, run) => {
      const entries = legacyConfig(1),
        version =
          bad === 'digest' ? 'srv-' + '0'.repeat(64) : legacyVersion(entries),
        old = await writeRevision(dir, version, entries)
      if (bad === 'mode') await chmod(join(old, 'pg.nt'), 0o600)
      await expect(syncSrvConfig(config(2), run)).rejects.toThrow()
      expect(await readlink(join(dir, 'srv'))).toBe(version)
      expect(
        (await readdir(dir)).some((name) => name.startsWith('.srv-config.'))
      ).toBe(false)
    })
})

test('launcher manifest check matches declaration lines exactly', async () => {
  await sandbox(async (dir, run) => {
    const name_li = config(1).map(([name]) => name),
      unit = join(dir, 'anydbd.service'),
      launcher = join(dir, 'anydbd-start'),
      legacy = 'local required=(' + name_li.join(' ') + ')\n',
      manifest =
        '  verify_srv_manifest "$1" "$2" 8 ' + name_li.join(' ') + '\n',
      check = async (body, exec_start = launcher) => {
        await writeFile(unit, 'ExecStart=' + exec_start + '\n')
        await writeFile(launcher, body)
        await run(srvLauncherCheck)
      },
      reject = async (body, exec_start = launcher) => {
        await writeFile(unit, 'ExecStart=' + exec_start + '\n')
        await writeFile(launcher, body)
        await expect(run(srvLauncherCheck)).rejects.toThrow()
      },
      stale = 'local required=(' + name_li.slice(0, 7).join(' ') + ')\n'
    await reject(stale)
    await reject('# ' + manifest.trimStart())
    await reject('echo "' + legacy.trimEnd() + '"\n')
    await reject('extra ' + legacy.trimEnd() + '\n')
    await reject(manifest.replace(' 8 ', ' 7 '))
    await check(legacy)
    await check(manifest)
    await check(verifier)
    await check(manifest, '-"' + launcher + '"')
    await check(legacy, '@' + launcher)
    await rm(unit)
    await expect(run(srvLauncherCheck)).rejects.toThrow()
  })
})

test('defaultRestartUnits skips only stale launchers and propagates other failures', async () => {
  await sandbox(async (dir) => {
    const name_li = config(1).map(([name]) => name),
      bin = join(dir, 'bin'),
      unit = join(dir, 'anydbd.service'),
      launcher = join(dir, 'anydbd-start'),
      marker = join(dir, 'restarted'),
      legacy = 'local required=(' + name_li.slice(0, 7).join(' ') + ')\n',
      manifest =
        '  verify_srv_manifest "$1" "$2" 8 ' + name_li.join(' ') + '\n',
      run = async (_ip, script) => {
        const child = Bun.spawn(['bash', '-c', script], {
          cwd: dir,
          env: {
            PATH: bin + ':' + process.env.PATH,
            UNIT_DIR: dir
          },
          stdout: 'pipe',
          stderr: 'pipe'
        })
        const exit = await child.exited,
          stdout = await new Response(child.stdout).text()
        if (exit) throw Error('restart script failed ' + exit)
        return { stdout }
      }
    await mkdir(bin)
    await writeFile(
      join(bin, 'systemctl'),
      '#!/bin/sh\ncase "$1" in\n' +
        '  list-unit-files) exit 0 ;;\n' +
        '  cat) cat "$UNIT_DIR/anydbd.service" ;;\n' +
        '  restart) printf "%s\\n" "$*" >> "$UNIT_DIR/restarted" ;;\n' +
        '  *) exit 80 ;;\n' +
        'esac\n'
    )
    await chmod(join(bin, 'systemctl'), 0o755)
    await writeFile(unit, 'ExecStart=' + launcher + '\n')
    await writeFile(launcher, legacy)
    await defaultRestartUnits('198.51.100.11', 22, ['anydbd.service'], run)
    expect(await Bun.file(marker).exists()).toBe(false)
    await writeFile(launcher, manifest)
    await defaultRestartUnits('198.51.100.11', 22, ['anydbd.service'], run)
    expect(await read(marker)).toBe('restart anydbd.service\n')
    await rm(marker)
    await rm(unit)
    await expect(
      defaultRestartUnits('198.51.100.11', 22, ['anydbd.service'], run)
    ).rejects.toThrow('41')
    await writeFile(unit, 'ExecStart=\n')
    await expect(
      defaultRestartUnits('198.51.100.11', 22, ['anydbd.service'], run)
    ).rejects.toThrow('42')
    await writeFile(unit, 'ExecStart=' + join(dir, 'missing') + '\n')
    await expect(
      defaultRestartUnits('198.51.100.11', 22, ['anydbd.service'], run)
    ).rejects.toThrow('43')
  })
})

test('pins the role directory at process start and blocks active migration without it', async () => {
  await sandbox(async (dir, run) => {
    await run(srvSwitchCheck, 'offline')
    await install(dir)
    await expect(run(srvSwitchCheck, 'active')).rejects.toThrow()
    await syncSrvConfig(config(1), run)
    await run(srvSwitchCheck, 'active')
    const start = () => run(verifier + '\n' + launch)
    const first = await readlink(join(dir, 'srv'))
    const args = (await start()).stdout.trim()
    expect(args).toBe('--conf-dir ' + join(dir, first))
    await syncSrvConfig(config(2), run)
    expect((await start()).stdout.trim()).not.toBe(args)
    expect(await read(join(dir, first, 'pg.nt'))).toContain('id: 1')
    await rm(join(dir, 'srv', 'pg.nt'))
    await expect(start()).rejects.toThrow()
    await expect(run(srvSwitchCheck, 'active')).rejects.toThrow()
  })
})

test('UL1_45 distinguishes absent and stopped units from failed or incomplete state probes', async () => {
  await sandbox(async (_, run) => {
    const check = srvSwitchCheck + 'echo switch'
    for (const state of ['absent', 'offline'])
      expect((await run(check, state)).stdout.trim()).toBe('switch')
    for (const state of ['broken', 'partial', 'moving'])
      await expect(run(check, state)).rejects.toThrow()
  })
})

test('UL1_45 verifies both service-account access and the installed CLI before a switch', async () => {
  await sandbox(async (dir, run) => {
    const check = srvSwitchCheck + 'echo switch',
      path = join(dir, 'anydbd')
    await syncSrvConfig(config(1), run)
    const current = await readlink(join(dir, 'srv'))
    await expect(run(check, 'active')).rejects.toThrow()
    for (const option of ['--config', '--conf-directory', 'See --conf-dir']) {
      await install(dir, option)
      await expect(run(check, 'active')).rejects.toThrow()
    }
    await install(dir, '--conf-dir', 1)
    await expect(run(check, 'active')).rejects.toThrow()
    await install(dir)
    await chmod(path, 0o644)
    await expect(run(check, 'active')).rejects.toThrow()
    await chmod(path, 0o755)
    await expect(run(check, 'unreadable')).rejects.toThrow()
    await chmod(dir, 0o700)
    await expect(run(check, 'active')).rejects.toThrow()
    await chmod(dir, 0o750)
    expect((await run(check, 'active')).stdout.trim()).toBe('switch')
    expect(await readlink(join(dir, 'srv'))).toBe(current)
  })
})
