import { rootReport } from './rootVerify.js'

const DIR_LI = [
    ['root_dir', '/'],
    ['etc_dir', '/etc'],
    ['opt_dir', '/opt'],
    ['bin_dir', '/opt/bin'],
    ['admin_dir', '/root']
  ],
  CHECK_LI = [
    ['statime', 'ntpd', 'service_state ntpd-rs', /^active$/],
    [
      'zram',
      'zram',
      'swapon --show=NAME --raw --noheadings | grep -m1 "^/dev/zram[0-9]"',
      /^\/dev\/zram\d+$/
    ],
    ['mise', 'bun', '/opt/mise/shims/bun --version', /^\d+\.\d+\.\d+/],
    [
      'rust',
      'rustc',
      'CARGO_HOME=/opt/rust RUSTUP_HOME=/opt/rust rustc --version',
      /^rustc \d+\.\d+\.\d+/
    ],
    ['agy', 'agy', 'agy --version', /^\d+\.\d+\.\d+$/]
  ],
  quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'"

export const fullSample = (soft_li, repo_li) => {
    const line_li = [
      'cd /',
      'sample tmp_fs findmnt -nro FSTYPE -M /tmp',
      "tmp_attr() { lsattr -d /tmp | awk '{print $1}'; }",
      'sample tmp_attr tmp_attr',
      "sample ssh_key stat -c '%a' /root/.ssh/id_ed25519",
      `service_state() {
  local state status deadline=$((SECONDS + 30))
  while true; do
    status=0
    state=$(systemctl is-active "$1") || status=$?
    case "$state" in
      activating|inactive)
        (( status == 0 || status == 3 )) || return "$status"
        (( SECONDS < deadline )) || break
        sleep 1 || return 1 ;;
      *) (( status == 0 )) || return "$status"; break ;;
    esac
  done
  echo "$state"
}`,
      'sample tune service_state sys-tune',
      'nscd_load=$(systemctl show -p LoadState --value nscd.service) || [[ $? == 4 && "$nscd_load" == not-found ]] || exit 1',
      'echo "nscd_load=$nscd_load"',
      'if [[ "$nscd_load" == loaded ]]; then sample nscd service_state nscd.service; fi',
      'sudo -n -u nobody -- "$(command -v getent)" ahostsv4 localhost >/dev/null',
      'echo "lookup=ok"',
      "init_done=$(find /var/lib/tool-init -maxdepth 1 -type f -name '*.done' -size +0c -printf '%f\\n' | sed 's/\\.done$//' | sort | paste -sd, -) || init_done=",
      'echo "init_done=$init_done"'
    ]
    for (const [key, path] of DIR_LI) {
      line_li.push('sample ' + key + " stat -c '%F:%u:%a' " + path)
    }
    for (const [soft, key, command] of CHECK_LI) {
      if (soft === 'agy' || soft_li.includes(soft)) {
        line_li.push('value=$(' + command + ')', 'echo "' + key + '=$value"')
      }
    }
    if (repo_li.length)
      line_li.push('sample git_user git config --global --includes user.name')
    for (const [key, repo] of repo_li) {
      line_li.push(
        'head=$(GIT_TERMINAL_PROMPT=0 timeout 30 git ls-remote --exit-code -- ' +
          quote(repo) +
          ' HEAD 2>/dev/null | awk \'$2 == "HEAD" {print $1}\') || head=',
        'echo "' + key + '=$head"'
      )
    }
    return line_li.join('\n') + '\n'
  },
  fullVerify = (report, soft_li, init_li, repo_li) => {
    const map = rootReport(report),
      check = (key, pattern) => {
        if (!pattern.test(map.get(key) ?? ''))
          throw new Error('Invalid full system field ' + key)
      }
    check('ssh_key', /^600$/)
    check('tmp_fs', /^btrfs$/)
    check('tmp_attr', /C/)
    check('tune', /^active$/)
    check('lookup', /^ok$/)
    check('nscd_load', /^(loaded|not-found)$/)
    if (map.get('nscd_load') === 'loaded') check('nscd', /^active$/)
    for (const [key, path] of DIR_LI) {
      // System paths must be traversable, never writable by other users.
      check(
        key,
        path === '/root' ? /^directory:0:700$/ : /^directory:0:[57][15][15]$/
      )
    }
    for (const [soft, key, , pattern] of CHECK_LI) {
      if (soft === 'agy' || soft_li.includes(soft)) check(key, pattern)
    }
    const done = new Set(map.get('init_done')?.split(','))
    for (const name of soft_li) {
      if (init_li.includes(name + '.sh') && !done.has(name)) {
        throw new Error('Missing initialization for ' + name)
      }
    }
    if (repo_li.length) check('git_user', /\S/)
    for (const [key] of repo_li)
      check(key, /^(?!0+$)[a-f0-9]{40}([a-f0-9]{24})?$/)
  }
