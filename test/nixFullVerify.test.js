import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { dirname } from 'node:path'
import { fullSample, fullVerify } from '../nix/setup/lib/fullVerify.js'
import { ROOT_SAMPLE_SH } from '../nix/setup/lib/rootVerify.js'

const FILTER_PATH = ['awk', 'grep', 'sed', 'sort', 'paste']
    .map((cmd) => dirname(Bun.which(cmd)))
    .join(':'),
  SOFT = ['statime', 'zram', 'mise', 'rust', 'anydb/srv'],
  INIT = ['fish.sh', 'mise.sh', 'rust.sh', 'nvim.sh'],
  REPO = [
    ['git_clone', "fixture'ops"],
    ['git_clone_conf', 'fixture-conf']
  ],
  HEAD = '1234567890abcdef1234567890abcdef12345678',
  MOCK =
    ROOT_SAMPLE_SH.slice(0, ROOT_SAMPLE_SH.indexOf('lvm_value()')) +
    `
echo v6_ping=fail
lsattr() { [[ "$*" == '-d /tmp' ]] || return 1; echo '----------C------- /tmp'; }
git() { [[ "$*" == 'config --global --includes user.name' ]] || return 1; echo 'Fixture User'; }
findmnt() { echo btrfs; }
stat() {
  case "$3" in
    /root/.ssh/id_ed25519) echo 600; return "\${key_status:-0}" ;;
    /root) echo directory:0:700 ;;
    /|/etc|/opt|/opt/bin) echo directory:0:755 ;;
    *) exit 1 ;;
  esac
}
systemctl() {
  case "$*" in
    'show -p LoadState --value nscd.service') echo loaded ;;
    'is-active nscd.service'|'is-active ntpd-rs'|'is-active sys-tune') echo active ;;
    *) exit 1 ;;
  esac
}
getent() { exit 1; }
sudo() { [[ "$*" == '-n -u nobody -- getent ahostsv4 localhost' ]]; }
find() { printf 'mise.done\\nrust.done\\n'; }
swapon() { echo /dev/zram0; }
function /opt/mise/shims/bun { echo 1.3.1; }
rustc() { echo 'rustc 1.95.0-nightly (test)'; }
agy() { echo 1.6.4; }
timeout() {
  [[ "$1 $2 $3 $4 $5" == '30 git ls-remote --exit-code --' && "$7" == HEAD ]] || return 1
  [[ "$6" == "fixture'ops" || "$6" == fixture-conf ]] || return 1
  echo '${HEAD} HEAD'
}
`,
  run = (override = '', soft_li = SOFT, repo_li = REPO) =>
    spawnSync(Bun.which('bash'), ['-s'], {
      input: MOCK + override + '\n' + fullSample(soft_li, repo_li),
      env: { PATH: FILTER_PATH },
      encoding: 'utf8'
    }),
  verify = (report) => fullVerify(report, SOFT, INIT, REPO)

test('reads required service, directory, tool and repository evidence', () => {
  const { stdout, stderr, status } = run()
  expect(stderr).toBe('')
  expect(status).toBe(0)
  expect(() => verify(stdout)).not.toThrow()
  expect(() => verify(stdout + 'lookup=ok\n')).toThrow('Duplicate field')
  expect(() =>
    verify(stdout.replace(HEAD, HEAD + HEAD.slice(0, 24)))
  ).not.toThrow()
})

test('rejects inaccessible or writable system paths and an exposed home', () => {
  const { stdout } = run()
  for (const key of ['root_dir', 'etc_dir', 'opt_dir', 'bin_dir']) {
    for (const value of [
      'directory:0:700',
      'directory:0:777',
      'directory:1:755',
      'symbolic link:0:755'
    ]) {
      expect(() =>
        verify(stdout.replace(key + '=directory:0:755', key + '=' + value))
      ).toThrow(key)
    }
  }
  expect(() =>
    verify(stdout.replace('directory:0:700', 'directory:0:755'))
  ).toThrow('admin_dir')
  expect(() => verify(stdout.replace('ssh_key=600', 'ssh_key=644'))).toThrow(
    'ssh_key'
  )
})

test('does not require unselected software, unconfigured repositories or IPv6', () => {
  const { stdout, status } = run(
    'find() { return 1; }\nsystemctl() { if [[ "$1" == show ]]; then echo not-found; else echo active; fi; }',
    [],
    []
  )
  expect(status).toBe(0)
  expect(stdout).not.toMatch(/bun=|rustc=|git_clone|git_user|ntpd=|zram=/)
  expect(() => fullVerify(stdout, [], INIT, [])).not.toThrow()
  expect(() => fullVerify(stdout, ['fish'], INIT, [])).toThrow('fish')
})

test('rejects stale or absent evidence without printing repository details', () => {
  const { stdout } = run()
  for (const [key, value] of [
    ['tmp_fs', 'tmpfs'],
    ['tmp_attr', '-------'],
    ['tune', 'inactive'],
    ['nscd', 'failed'],
    ['nscd_load', 'error'],
    ['lookup', 'failed'],
    ['ntpd', 'inactive'],
    ['zram', ''],
    ['bun', 'missing'],
    ['rustc', 'missing'],
    ['agy', 'missing'],
    ['git_user', '   '],
    ['git_clone', '0'.repeat(40)],
    ['git_clone_conf', '']
  ]) {
    const field = stdout.split('\n').find((line) => line.startsWith(key + '='))
    expect(field).toBeDefined()
    expect(() => verify(stdout.replace(field, key + '=' + value))).toThrow(key)
    expect(() => verify(stdout.replace(field, ''))).toThrow(key)
  }
  expect(() => verify(stdout.replace('mise,rust', 'mise,rustup'))).toThrow(
    'rust'
  )
  expect(() => verify(stdout.replace('mise,rust', 'rust'))).toThrow('mise')
})

test('rejects failed probes even after partial output', () => {
  expect(run('sudo() { return 1; }').status).not.toBe(0)
  const git = run("timeout() { echo '" + HEAD + " HEAD'; return 1; }"),
    init = run('find() { echo mise.done; echo rust.done; return 1; }')
  expect(() => verify(git.stdout)).toThrow('git_clone')
  expect(() => verify(init.stdout)).toThrow('mise')
})

test('allows a service to finish starting and fails a stalled startup', () => {
  const starting = `systemctl() {
  if [[ "$1" == show ]]; then echo loaded
  elif [[ "$2" == sys-tune && -z "$ready" ]]; then echo activating; return 3
  else echo active; fi
}
ready=`,
    ok = run(starting + '\nsleep() { ready=1; }'),
    stalled = run(starting + '\nsleep() { SECONDS=$((SECONDS + 31)); }')
  expect(ok.status).toBe(0)
  expect(() => verify(ok.stdout)).not.toThrow()
  expect(() => verify(stalled.stdout)).toThrow('tune')
})

test('requires successful probes even after plausible service output', () => {
  for (const command of [
    'is-active sys-tune',
    'is-active ntpd-rs',
    'is-active nscd.service',
    'show -p LoadState --value nscd.service'
  ]) {
    const failed = run(`systemctl() {
  if [[ "$1" == show ]]; then echo loaded; else echo active; fi
  [[ "$*" != '${command}' ]]
}`)
    expect(failed.status, command).not.toBe(0)
  }
})

test('accepts missing nscd and no configured repositories', () => {
  const result = run(
    `systemctl() {
  if [[ "$1" == show ]]; then echo not-found; return 4; fi
  echo active
}
git() { return 1; }`,
    [],
    []
  )
  expect(result.status).toBe(0)
  expect(() => fullVerify(result.stdout, [], INIT, [])).not.toThrow()
})

test('propagates failures reading /tmp attributes, key mode and Git identity', () => {
  for (const override of [
    'lsattr() { echo "----------C------- /tmp"; return 1; }',
    'key_status=1',
    'git() { echo "Fixture User"; return 1; }',
    'git() { return 1; }'
  ]) {
    expect(run(override).status).not.toBe(0)
  }
})

test('requires Git identity for each configured repository independently', () => {
  for (const repo of REPO) {
    const repo_li = [repo],
      result = run('', [], repo_li)
    expect(result.status).toBe(0)
    expect(() => fullVerify(result.stdout, [], INIT, repo_li)).not.toThrow()
    expect(() =>
      fullVerify(result.stdout.replace('Fixture User', ' '), [], INIT, repo_li)
    ).toThrow('git_user')
  }
})
