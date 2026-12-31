import { expect, test } from 'bun:test'
import read from '@1-/read'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const bashBin = Bun.which('bash') ?? 'bash'

// Exercise the actual remote script, including its EXIT trap, in a private tree.
const script = (await read('soft/lib/bun/install.sh')).replaceAll(
    /\/(opt|etc|run)\//g,
    '$root/$1/'
  ),
  shell = `
    set -eu
    mkdir -p "$root"/{opt/demo,etc/ops-demo,run/lock}
    cd "$root"
    if [ "$existing" = yes ] || [ "$existing" = restarting ]; then
      printf old >opt/demo/demo.js
      printf old >etc/ops-demo/config.json
      if [ "$existing" = yes ]; then touch running; fi
    fi
    if [ "$existing" = same ] || [ "$existing" = idle ]; then
      printf new >opt/demo/demo.js
      printf new >etc/ops-demo/config.json
      chmod 0600 opt/demo/demo.js
      chmod 0644 etc/ops-demo/config.json
      if [ "$existing" = same ]; then touch running; fi
    fi
    hostname() { echo fake; }
    flock() { :; }
    stat() { wc -c <"$3" | tr -d ' '; }
    systemd-run() { test "$fail" != check; }
    sleep() {
      if [ "$fail" = crash ]; then touch restarted; fi
    }
    systemctl() {
      case "$1" in
        show)
          case "$3" in
            Type) echo "$kind" ;;
            LoadState) echo loaded ;;
            InvocationID) if [ -f restarted ]; then echo second; else echo first; fi ;;
            ActiveState)
              if [ "$kind" = simple ]; then
                if [ -f running ]; then echo active
                elif [ "$existing" = restarting ]; then echo activating
                else echo inactive; fi
              elif [ -f waited ]; then echo inactive; else touch waited; echo activating; fi ;;
            *) return 1 ;;
          esac ;;

        is-active) test -e running ;;
        stop) touch touched; rm -f running ;;
        start|restart)
          touch touched
          if [ "$fail" = start ] && [ "$(cat opt/demo/demo.js)" = new ]; then return 1; fi
          if [ "$kind" = oneshot ] && [ ! -f waited ]; then return 1; fi
          touch running ;;
        *) return 1 ;;
      esac
    }
  `,
  install = async (kind, fail, existing = 'yes') => {
    const root = await mkdtemp(join(tmpdir(), 'ops-install-'))
    try {
      const proc = Bun.spawn(
          [bashBin, '-c', shell + script, '--', 'fake', 'demo', 'install', '3'],
          {
            env: {
              PATH: process.env.PATH ?? '/bin:/usr/bin',
              root,
              kind,
              fail,
              existing
            },
            stdin: new Blob(['new\nnew']),
            stderr: 'inherit'
          }
        ),
        status = await proc.exited,
        file = async (path) =>
          (await Bun.file(root + path).exists()) ? read(root + path) : null
      if (existing === 'same') {
        expect(await Bun.file(root + '/touched').exists()).toBe(false)
        expect(
          (await stat(root + '/etc/ops-demo/config.json')).mode & 0o777
        ).toBe(0o600)
        expect((await stat(root + '/opt/demo/demo.js')).mode & 0o777).toBe(
          0o644
        )
      }
      return [
        status,
        await file('/opt/demo/demo.js'),
        await file('/etc/ops-demo/config.json'),
        await Bun.file(root + '/running').exists()
      ]
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }

test('daemon start failure restores both files and previous running state', async () => {
  expect(await install('simple', 'start')).toEqual([1, 'old', 'old', true])
  expect(await install('simple', 'crash')).toEqual([1, 'old', 'old', true])
  expect(await install('simple', 'start', 'no')).toEqual([1, null, null, false])
})

test('timer resumes on failure, preflight cannot replace live files', async () => {
  expect(await install('oneshot', 'start')).toEqual([1, 'old', 'old', true])
  expect(await install('simple', 'check')).toEqual([1, 'old', 'old', true])
  expect(await install('oneshot', '')).toEqual([0, 'new', 'new', true])
  expect(await install('simple', '', 'no')).toEqual([0, 'new', 'new', true])
})

test('an unchanged install repairs file modes without restarting a live service', async () => {
  expect(await install('simple', '', 'same')).toEqual([0, 'new', 'new', true])
})

test('an unchanged inactive daemon must survive its startup check', async () => {
  expect(await install('simple', 'crash', 'idle')).toEqual([
    1,
    'new',
    'new',
    false
  ])
})

test('rollback restores a daemon waiting for automatic restart', async () => {
  expect(await install('simple', 'start', 'restarting')).toEqual([
    1,
    'old',
    'old',
    true
  ])
})
