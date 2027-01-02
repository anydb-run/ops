import { describe, expect, test } from 'bun:test'
import read from '@1-/read'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { env } from 'node:process'
import CONF_HOST_LI from 'conf/HOST.js'
import CONF_ET from 'conf/net/easytier.js'
import { HOST_IPV4, HOST_IPV6, HOST_NAME } from 'lib/host/flat.js'
import {
  CFG_CIDR_PREFIX,
  CFG_PORT,
  ET_IP,
  ET_LEAF,
  ET_MESH,
  ET_NAME,
  ET_OS,
  ET_OS_LINUX_ARM64,
  ET_OS_LINUX_X64,
  ET_OS_MAC_ARM64,
  ET_OS_NIXOS,
  ET_OS_WIN_ARM64,
  ET_OS_WIN_X64,
  ET_RELAY,
  ET_ROLE,
  ET_SSH,
  ET_V4,
  ET_V6,
  etMeshCidr,
  etNodeByName,
  etNodeLi,
  etPeerUriLi,
  etTomlBuild
} from 'lib/net/easytier.js'
import { meshCidrCheck } from '../tool/easytier/lib/pkg.js'

const hostByName = (name) => CONF_HOST_LI.find((h) => h[HOST_NAME] === name)

describe('easytier topology and TOML builder', () => {
  test('flattens all 12 nodes and inherits server public IPs from conf/HOST.js', () => {
    const node_li = etNodeLi(CONF_ET, CONF_HOST_LI),
      sea = etNodeByName('sea', node_li),
      s1 = etNodeByName('s1', node_li),
      n1 = etNodeByName('n1', node_li),
      c1 = etNodeByName('c-us-01', node_li),
      c2 = etNodeByName('c-us-02', node_li),
      c3 = etNodeByName('c-us-03', node_li),
      zm2 = etNodeByName('zm2', node_li),
      winyx = etNodeByName('winyx', node_li),
      pj = etNodeByName('pj', node_li),
      warm = etNodeByName('warm', node_li),
      realme = etNodeByName('realme', node_li),
      phone = etNodeByName('6t', node_li),
      n1_host = hostByName('n1'),
      c2_host = hostByName('c-us-02')

    expect(node_li.length).toBe(12)
    expect(n1[ET_ROLE]).toBe(ET_RELAY)
    expect(n1[ET_IP]).toBe('10.88.0.3')
    expect(n1[ET_OS]).toBe(ET_OS_NIXOS)
    expect(n1[ET_V4]).toBe(n1_host[HOST_IPV4])
    expect(n1[ET_V6]).toBe(n1_host[HOST_IPV6])

    expect(sea[ET_ROLE]).toBe(ET_RELAY)
    expect(sea[ET_IP]).toBe('10.88.0.1')
    expect(sea[ET_OS]).toBe(ET_OS_LINUX_X64)
    expect(sea[ET_V4].length).toBeGreaterThan(0)
    expect(sea[ET_SSH]).toBe('sea')

    expect(s1[ET_ROLE]).toBe(ET_RELAY)
    expect(s1[ET_IP]).toBe('10.88.0.2')
    expect(s1[ET_OS]).toBe(ET_OS_LINUX_X64)
    expect(s1[ET_V4].length).toBeGreaterThan(0)
    expect(s1[ET_V6].length).toBeGreaterThan(0)
    expect(s1[ET_SSH]).toBe('s1')

    expect(c1[ET_IP]).toBe('10.88.1.1')
    expect(c1[ET_OS]).toBe(ET_OS_NIXOS)
    expect(c2[ET_IP]).toBe('10.88.1.2')
    expect(c2[ET_V4]).toBe(c2_host[HOST_IPV4])
    expect(c2[ET_V6]).toBe(c2_host[HOST_IPV6])
    expect(c3[ET_IP]).toBe('10.88.1.3')

    expect(zm2[ET_ROLE]).toBe(ET_MESH)
    expect(zm2[ET_OS]).toBe(ET_OS_MAC_ARM64)
    expect(zm2[ET_IP]).toBe('10.88.10.1')

    expect(winyx[ET_ROLE]).toBe(ET_MESH)
    expect(winyx[ET_OS]).toBe(ET_OS_WIN_X64)
    expect(winyx[ET_IP]).toBe('10.88.10.2')

    expect(pj[ET_ROLE]).toBe(ET_MESH)
    expect(pj[ET_OS]).toBe(ET_OS_LINUX_X64)
    expect(pj[ET_IP]).toBe('10.88.10.3')

    expect(warm[ET_ROLE]).toBe(ET_MESH)
    expect(warm[ET_OS]).toBe(ET_OS_WIN_ARM64)
    expect(warm[ET_IP]).toBe('10.88.10.4')

    expect(realme[ET_ROLE]).toBe(ET_MESH)
    expect(realme[ET_OS]).toBe(ET_OS_WIN_X64)
    expect(realme[ET_IP]).toBe('10.88.10.6')

    expect(phone[ET_ROLE]).toBe(ET_LEAF)
    expect(phone[ET_OS]).toBe(ET_OS_LINUX_ARM64)
    expect(phone[ET_IP]).toBe('10.88.10.5')
  })

  test('rejects remote or mixed targets for staging before any installation', () => {
    for (const arg_li of [
      ['--all'],
      ['sea'],
      ['local', 'pj'],
      ['local', '--name', 'winyx']
    ]) {
      const result = Bun.spawnSync(
        [
          process.execPath,
          'tool/easytier/setup.js',
          '--stage-local',
          ...arg_li
        ],
        { env: { PATH: '/dev/null' } }
      )
      expect(result.exitCode).toBe(1)
      expect(result.stderr.toString()).toContain('--stage-local requires')
    }
  })

  test('renders relay, server, mesh, and leaf TOML with QUIC enabled', () => {
    const node_li = etNodeLi(CONF_ET, CONF_HOST_LI),
      port = CONF_ET[CFG_PORT],
      quic_port = port + 2,
      sea = etNodeByName('sea', node_li),
      s1 = etNodeByName('s1', node_li),
      c2 = etNodeByName('c-us-02', node_li),
      zm2 = etNodeByName('zm2', node_li),
      winyx = etNodeByName('winyx', node_li),
      pj = etNodeByName('pj', node_li),
      warm = etNodeByName('warm', node_li),
      realme = etNodeByName('realme', node_li),
      phone = etNodeByName('6t', node_li),
      sea_peers = etPeerUriLi(sea, node_li, port),
      s1_peers = etPeerUriLi(s1, node_li, port),
      c2_toml = etTomlBuild(c2, node_li, CONF_ET),
      zm2_toml = etTomlBuild(zm2, node_li, CONF_ET),
      winyx_toml = etTomlBuild(winyx, node_li, CONF_ET),
      pj_toml = etTomlBuild(pj, node_li, CONF_ET),
      warm_toml = etTomlBuild(warm, node_li, CONF_ET),
      realme_toml = etTomlBuild(realme, node_li, CONF_ET),
      phone_toml = etTomlBuild(phone, node_li, CONF_ET)

    expect(sea_peers).not.toContain('tcp://' + sea[ET_V4] + ':' + port)
    expect(sea_peers).toContain('tcp://' + s1[ET_V4] + ':' + port)
    expect(sea_peers).toContain('udp://' + s1[ET_V4] + ':' + port)
    expect(sea_peers).toContain('quic://' + s1[ET_V4] + ':' + quic_port)
    expect(sea_peers).toContain('quic://[' + s1[ET_V6] + ']:' + quic_port)
    expect(sea_peers).toContain('quic://' + c2[ET_V4] + ':' + quic_port)

    expect(s1_peers).not.toContain('tcp://' + s1[ET_V4] + ':' + port)
    expect(s1_peers).toContain('quic://' + sea[ET_V4] + ':' + quic_port)

    expect(c2_toml).toContain('ipv4 = "10.88.1.2/16"')
    expect(c2_toml).toContain('quic://0.0.0.0:' + quic_port)
    expect(c2_toml).toContain('quic://[::]:' + quic_port)
    expect(c2_toml).not.toContain('tcp://[::]:')
    expect(c2_toml).not.toContain('udp://[::]:')
    expect(c2_toml).toContain('tcp://0.0.0.0:' + port)
    expect(c2_toml).toContain('udp://0.0.0.0:' + port)
    expect(c2_toml).toContain('enable_ipv6 = true')
    expect(c2_toml).toContain('enable_quic_proxy = true')
    expect(c2_toml).toContain(
      'uri = "quic://' + s1[ET_V4] + ':' + quic_port + '"'
    )
    expect(c2_toml).not.toContain(
      'uri = "tcp://' + c2[ET_V4] + ':' + port + '"'
    )
    expect(c2_toml).toContain('dev_name = "et0"')
    expect(c2_toml).toContain('multi_thread = true')
    expect(c2_toml).not.toContain('relay_network_whitelist')

    for (const toml of [zm2_toml, winyx_toml, warm_toml, realme_toml]) {
      expect(toml).not.toContain('dev_name')
      expect(toml).toContain('tcp://0.0.0.0:' + port)
      expect(toml).toContain('quic://0.0.0.0:' + quic_port)
      expect(toml).toContain('multi_thread = true')
      expect(toml).toContain('enable_quic_proxy = true')
      expect(toml).not.toContain('relay_network_whitelist')
    }
    expect(zm2_toml).toContain('hostname = "' + zm2[ET_NAME] + '"')

    expect(pj_toml).toContain('dev_name = "et0"')
    expect(pj_toml).toContain('quic://0.0.0.0:' + quic_port)
    expect(pj_toml).toContain('multi_thread = true')
    expect(pj_toml).not.toContain('relay_network_whitelist')

    for (const node of node_li) {
      const toml = Bun.TOML.parse(etTomlBuild(node, node_li, CONF_ET))
      if (node[ET_ROLE] === ET_LEAF) {
        expect(toml.listeners).toEqual([])
        continue
      }
      expect(toml.flags.enable_ipv6).toBe(true)
      expect(toml.listeners).toEqual([
        'tcp://0.0.0.0:' + port,
        'udp://0.0.0.0:' + port,
        'quic://0.0.0.0:' + quic_port,
        'quic://[::]:' + quic_port
      ])
      const uri_li = toml.peer.map((peer) => peer.uri)
      expect(new Set(uri_li).size).toBe(uri_li.length)
      expect(uri_li).toEqual(etPeerUriLi(node, node_li, port))
    }

    expect(phone_toml).toContain('dev_name = "et0"')
    expect(phone_toml).toContain('listeners = []')
    expect(phone_toml).toContain('multi_thread = false')
    expect(phone_toml).toContain('enable_quic_proxy = true')
    expect(phone_toml).toContain('relay_network_whitelist = ""')
  })

  test('all platform EasyTier configs enforce autostart, auto-restart, and bounded auto-cleaned logs', async () => {
    const [nix_et, linux_js, win_js, mac_js] = await Promise.all([
      read('./nix/soft/easytier.nix'),
      read('./tool/easytier/lib/linux.js'),
      read('./tool/easytier/lib/win.js'),
      read('./tool/easytier/lib/mac.js')
    ])

    for (const src of [nix_et, linux_js, win_js]) {
      expect(src).toContain('--console-log-level off')
      expect(src).toContain('--file-log-level off')
      expect(src).not.toContain('--file-log-level error')
    }

    expect(nix_et).toContain('StartLimitIntervalSec = 0;')
    expect(nix_et).toContain('e /var/log/easytier - - - 3d')

    expect(linux_js).toContain('StartLimitIntervalSec=0')
    expect(linux_js).toContain('enable-linger')
    expect(linux_js).toContain('e /var/log/easytier - - - 3d')
    expect(linux_js).toContain('from all unreachable')
    expect(linux_js).toContain('pref 9000')

    expect(win_js).toContain('sc.exe failure EasyTier reset= 86400')
    expect(win_js).toContain('sc.exe failureflag EasyTier 1')
    expect(win_js).toContain('EasyTierLogClean')
    expect(win_js).toContain('OpenSSH-Server-EasyTier')
    expect(win_js).toContain('profile=any')

    expect(etMeshCidr('10.88.10.4', 16)).toBe('10.88.0.0/16')
    expect(etMeshCidr('10.88.10.5', 24)).toBe('10.88.10.0/24')
    expect(etMeshCidr('10.88.10.5', 0)).toBe('0.0.0.0/0')

    expect(mac_js).toMatch(
      /<string>--file-log-level<\/string>\s*<string>off<\/string>/
    )
    expect(mac_js).not.toContain('<string>error</string>')
    expect(mac_js).toContain('/etc/newsyslog.d/easytier.conf')
  })
})

const bundleEasytierModule = async (rel_entry, ver_obj) => {
  const built = await Bun.build({
    entrypoints: [join(import.meta.dirname, '..', rel_entry)],
    target: 'bun',
    plugins: [
      {
        name: 'offline-easytier-test',
        setup(build) {
          build.onResolve(
            { filter: /^(lib\/zx\.js|@1-\/read)$/ },
            ({ path }) => ({ path, namespace: 'et-stub' })
          )
          build.onLoad({ filter: /.*/, namespace: 'et-stub' }, ({ path }) => {
            if (path === '@1-/read') {
              return {
                contents:
                  'export default async () => ' +
                  JSON.stringify(JSON.stringify(ver_obj)),
                loader: 'js'
              }
            }
            return {
              contents: [
                'const zx = (strings, ...values) => {',
                '  const call = { strings: [...strings], values, stdin: "" }',
                '  const stub = globalThis.__opsEtTestStub',
                '  stub.calls.push(call)',
                '  let quiet_mode = false, nothrow_mode = false',
                '  const run = async () => {',
                '    const res = await stub.exec(call, { quiet: quiet_mode, nothrow: nothrow_mode })',
                '    if (!nothrow_mode && res.exitCode !== 0) {',
                '      throw new Error(res.stderr || "stub command failed: " + res.exitCode)',
                '    }',
                '    return res',
                '  }',
                '  const proc = {',
                '    stdin: { write: (s) => { call.stdin += s }, end: () => {} },',
                '    quiet: () => { quiet_mode = true; return proc },',
                '    nothrow: () => { nothrow_mode = true; return proc },',
                '    then: (onFulfilled, onRejected) => run().then(onFulfilled, onRejected),',
                '    catch: (onRejected) => run().catch(onRejected)',
                '  }',
                '  return proc',
                '}',
                'export default zx'
              ].join('\n'),
              loader: 'js'
            }
          })
        }
      }
    ]
  })
  return import(
    'data:text/javascript;base64,' +
      Buffer.from(await built.outputs[0].arrayBuffer()).toString('base64')
  )
}

describe('easytier archive verification and temp directory isolation', () => {
  test('nix/ver.json pins SRI sha256 for all supported EasyTier platforms and scripts avoid fixed /tmp paths', async () => {
    const [ver_raw, pkg_js, linux_js, mac_js, win_js] = await Promise.all([
        read('./nix/ver.json'),
        read('./tool/easytier/lib/pkg.js'),
        read('./tool/easytier/lib/linux.js'),
        read('./tool/easytier/lib/mac.js'),
        read('./tool/easytier/lib/win.js')
      ]),
      ver = JSON.parse(ver_raw)

    for (const sys of [
      'x86_64-linux',
      'aarch64-linux',
      'aarch64-darwin',
      'x86_64-windows',
      'aarch64-windows'
    ]) {
      expect(ver.softHash?.easytier?.[sys]).toMatch(
        /^sha256-[A-Za-z0-9+/]{43}=$/
      )
    }

    for (const src of [pkg_js, linux_js, mac_js, win_js]) {
      expect(src).not.toContain('/tmp/easytier-setup')
      expect(src).not.toContain('/tmp/easytier.zip')
      expect(src).not.toContain('/tmp/et-extract')
      expect(src).not.toContain('mac-extract')
      expect(src).not.toContain('/c/tmp')
    }

    expect(pkg_js).toContain('mkdtemp(')
    expect(pkg_js).toContain('rename(')
    expect(linux_js).toContain('mktemp -d')
    expect(linux_js).toContain('trap cleanup EXIT')
    expect(mac_js).toContain('mkdtemp(')
    expect(mac_js).toContain('finally')
    expect(win_js).toContain('mktemp -d')
    expect(win_js).toContain('trap cleanup EXIT')
    expect(win_js).toContain('try { Expand-Archive')
    expect(win_js).toContain('finally { Remove-Item')
  })

  test('meshCidrCheck accepts valid IPv4/IPv6 CIDRs and rejects malformed or injected values', () => {
    for (const valid of [
      '10.88.0.0/16',
      '0.0.0.0/0',
      '192.168.1.0/24',
      'fd00::/8',
      '2001:db8::/32',
      '::/0'
    ]) {
      expect(meshCidrCheck(valid)).toBe(valid)
    }

    for (const bad of [
      '',
      null,
      123,
      '10.88.0.0',
      '10.88.0.0/33',
      '10.88.0.0/-1',
      '10.88.0.0/08',
      '10.88.0.0/16/24',
      '10.88.0.0/16; id',
      "10.88.0.0/16' && touch /tmp/pwn",
      'fd00::/129',
      'fe80::1%eth0/64',
      'not-an-ip/24'
    ]) {
      expect(() => meshCidrCheck(bad)).toThrow('Invalid EasyTier mesh_cidr')
    }
  })

  test('pkg.js rejects missing hash, wrong download hash, and poisoned cache while cleaning staging dirs', async () => {
    const cache_home = await mkdtemp(join(tmpdir(), 'et-cache-home-')),
      prev_xdg = env.XDG_CACHE_HOME,
      good_payload = Buffer.from('verified-easytier-archive-bytes'),
      good_sri =
        'sha256-' + createHash('sha256').update(good_payload).digest('base64'),
      bad_payload = Buffer.from('tampered-easytier-archive-bytes'),
      ver_base = {
        soft: { easytier: '2.7.1' },
        softHash: {
          easytier: {
            'x86_64-linux': good_sri
          }
        }
      },
      calls = []

    env.XDG_CACHE_HOME = cache_home
    try {
      // 1. Missing hash for platform fails before any download.
      const missing_pkg = await bundleEasytierModule(
        'tool/easytier/lib/pkg.js',
        ver_base
      )
      globalThis.__opsEtTestStub = {
        calls,
        exec: async () => ({ exitCode: 0, stdout: '', stderr: '' })
      }
      await expect(missing_pkg.etZipFetch(ET_OS_MAC_ARM64)).rejects.toThrow(
        'Missing or invalid EasyTier softHash for aarch64-darwin'
      )
      expect(calls).toEqual([])

      // 2. Tampered download fails SHA-256 check, never writes cache, and removes staging dir.
      calls.length = 0
      globalThis.__opsEtTestStub = {
        calls,
        exec: async (call) => {
          if (call.strings[0].startsWith('curl ')) {
            await writeFile(call.values[0], bad_payload)
          }
          return { exitCode: 0, stdout: '', stderr: '' }
        }
      }
      await expect(missing_pkg.etZipFetch(ET_OS_LINUX_X64)).rejects.toThrow(
        'SHA-256 mismatch'
      )
      expect(calls.length).toBe(1)
      const cache_dir = join(cache_home, 'ops', 'easytier'),
        asset = missing_pkg.etAssetByOs(ET_OS_LINUX_X64),
        zip_path = join(cache_dir, asset)
      expect(existsSync(zip_path)).toBe(false)
      expect(await readdir(cache_dir)).toEqual([])

      // 3. Valid download verifies SHA-256, renames atomically into user cache, and cleans staging dir.
      calls.length = 0
      globalThis.__opsEtTestStub = {
        calls,
        exec: async (call) => {
          if (call.strings[0].startsWith('curl ')) {
            await writeFile(call.values[0], good_payload)
          }
          return { exitCode: 0, stdout: '', stderr: '' }
        }
      }
      const fetched = await missing_pkg.etZipFetch(ET_OS_LINUX_X64)
      expect(fetched).toBe(zip_path)
      expect(calls.length).toBe(1)
      expect(await readdir(cache_dir)).toEqual([asset])
      expect(await readFile(zip_path)).toEqual(good_payload)
      expect((await stat(zip_path)).mode & 0o777).toBe(0o600)

      // 4. Cache hit with valid hash succeeds without re-downloading.
      calls.length = 0
      expect(await missing_pkg.etZipFetch(ET_OS_LINUX_X64)).toBe(zip_path)
      expect(calls).toEqual([])

      // 5. Poisoned cache entry fails closed and deletes the tampered file.
      await writeFile(zip_path, bad_payload)
      await expect(missing_pkg.etZipFetch(ET_OS_LINUX_X64)).rejects.toThrow(
        'cached archive SHA-256 mismatch'
      )
      expect(existsSync(zip_path)).toBe(false)
      expect(calls).toEqual([])

      // 6. Symlink cache entry fails closed without following the link.
      const decoy_path = join(cache_home, 'decoy.zip')
      await writeFile(decoy_path, good_payload)
      await symlink(decoy_path, zip_path)
      await expect(missing_pkg.etZipFetch(ET_OS_LINUX_X64)).rejects.toThrow(
        'Invalid EasyTier cache entry'
      )
      expect(calls).toEqual([])
    } finally {
      delete globalThis.__opsEtTestStub
      if (prev_xdg === undefined) delete env.XDG_CACHE_HOME
      else env.XDG_CACHE_HOME = prev_xdg
      await rm(cache_home, { recursive: true, force: true })
    }
  })

  test('linuxInstall, macInstall, and winInstall fail closed before privilege escalation and clean remote temp dirs', async () => {
    const cache_home = await mkdtemp(join(tmpdir(), 'et-inst-cache-')),
      prev_xdg = env.XDG_CACHE_HOME,
      good_payload = Buffer.from('verified-archive'),
      good_sri =
        'sha256-' + createHash('sha256').update(good_payload).digest('base64'),
      ver_ok = {
        soft: { easytier: '2.7.1' },
        softHash: {
          easytier: {
            'x86_64-linux': good_sri,
            'aarch64-darwin': good_sri,
            'x86_64-windows': good_sri
          }
        }
      },
      ver_missing = {
        soft: { easytier: '2.7.1' },
        softHash: { easytier: {} }
      },
      et_conf = [
        'net-test',
        'secret-test',
        16,
        11010,
        [
          [
            ET_MESH,
            [
              [
                'lx-1',
                '10.88.10.3',
                ET_OS_LINUX_X64,
                '198.51.100.10',
                '',
                'lx-1'
              ],
              ['mac-1', '10.88.10.1', ET_OS_MAC_ARM64, '', '', 'mac-1'],
              ['win-1', '10.88.10.2', ET_OS_WIN_X64, '', '', 'win-1']
            ]
          ]
        ]
      ],
      node_li = etNodeLi(et_conf, []),
      lx_node = etNodeByName('lx-1', node_li),
      mac_node = etNodeByName('mac-1', node_li),
      win_node = etNodeByName('win-1', node_li),
      calls = []

    env.XDG_CACHE_HOME = cache_home
    try {
      // Missing hashes reject all platform installers before ssh/scp/sudo/install.
      const [{ default: lxMiss }, { default: macMiss }, { default: winMiss }] =
        await Promise.all([
          bundleEasytierModule('tool/easytier/lib/linux.js', ver_missing),
          bundleEasytierModule('tool/easytier/lib/mac.js', ver_missing),
          bundleEasytierModule('tool/easytier/lib/win.js', ver_missing)
        ])
      globalThis.__opsEtTestStub = {
        calls,
        exec: async (call) => {
          if (call.strings[0].includes('--version')) {
            return { exitCode: 1, stdout: '', stderr: '' }
          }
          return { exitCode: 0, stdout: '', stderr: '' }
        }
      }
      await expect(lxMiss(lx_node, node_li, et_conf)).rejects.toThrow(
        'Missing or invalid EasyTier softHash'
      )
      await expect(winMiss(win_node, node_li, et_conf)).rejects.toThrow(
        'Missing or invalid EasyTier softHash'
      )
      await expect(macMiss(mac_node, node_li, et_conf)).rejects.toThrow(
        'Missing or invalid EasyTier softHash'
      )
      expect(
        calls.some(
          (c) =>
            c.strings[0].startsWith('scp ') ||
            c.strings[0].startsWith('ssh ') ||
            c.strings[0].startsWith('sudo ') ||
            c.strings[0].startsWith('install ')
        )
      ).toBe(false)

      // Invalid mesh_cidr rejects linuxInstall and winInstall before download or ssh.
      const [{ default: lxOk }, { default: macOk }, { default: winOk }] =
        await Promise.all([
          bundleEasytierModule('tool/easytier/lib/linux.js', ver_ok),
          bundleEasytierModule('tool/easytier/lib/mac.js', ver_ok),
          bundleEasytierModule('tool/easytier/lib/win.js', ver_ok)
        ])
      calls.length = 0
      const bad_conf = [...et_conf]
      bad_conf[CFG_CIDR_PREFIX] = '16; id'
      await expect(lxOk(lx_node, node_li, bad_conf)).rejects.toThrow(
        'Invalid EasyTier mesh_cidr'
      )
      await expect(winOk(win_node, node_li, bad_conf)).rejects.toThrow(
        'Invalid EasyTier mesh_cidr'
      )
      expect(calls).toEqual([])

      // Valid linuxInstall uses mktemp -d + trap cleanup EXIT, and cleans remote dir on scp failure.
      calls.length = 0
      globalThis.__opsEtTestStub = {
        calls,
        exec: async (call) => {
          const cmd0 = call.strings[0]
          if (cmd0.startsWith('curl ')) {
            await writeFile(call.values[0], good_payload)
            return { exitCode: 0, stdout: '', stderr: '' }
          }
          if (cmd0.startsWith('ssh ') && call.stdin.includes('mktemp -d')) {
            return {
              exitCode: 0,
              stdout: '/tmp/easytier.AbCdEf1234\n',
              stderr: ''
            }
          }
          if (cmd0.startsWith('scp ')) {
            return { exitCode: 1, stdout: '', stderr: 'scp failed' }
          }
          return { exitCode: 0, stdout: '', stderr: '' }
        }
      }
      await expect(lxOk(lx_node, node_li, et_conf)).rejects.toThrow(
        'scp failed'
      )
      expect(
        calls.find((c) => c.strings[0].startsWith('scp '))?.values[1]
      ).toBe('lx-1:/tmp/easytier.AbCdEf1234/easytier.zip')
      expect(
        calls.some(
          (c) =>
            c.strings[0].startsWith('ssh ') &&
            c.stdin.includes('rm -rf -- "/tmp/easytier.AbCdEf1234"')
        )
      ).toBe(true)

      // Valid linuxInstall happy path sends isolated ET_TMP_DIR and trap cleanup EXIT.
      calls.length = 0
      globalThis.__opsEtTestStub = {
        calls,
        exec: async (call) => {
          const cmd0 = call.strings[0]
          if (cmd0.startsWith('ssh ') && call.stdin.includes('mktemp -d')) {
            return {
              exitCode: 0,
              stdout: '/tmp/easytier.Happy12345\n',
              stderr: ''
            }
          }
          return { exitCode: 0, stdout: '', stderr: '' }
        }
      }
      await lxOk(lx_node, node_li, et_conf)
      const lx_script = calls.at(-1).stdin
      expect(lx_script).toContain('ET_TMP_DIR=/tmp/easytier.Happy12345')
      expect(lx_script).toContain('trap cleanup EXIT')
      expect(lx_script).not.toContain('/tmp/easytier.zip')
      expect(lx_script).not.toContain('/tmp/et-extract')

      // Valid winInstall uses remote .easytier.* mktemp dir + PowerShell try/finally + trap cleanup EXIT.
      calls.length = 0
      globalThis.__opsEtTestStub = {
        calls,
        exec: async (call) => {
          const cmd0 = call.strings[0]
          if (cmd0.startsWith('curl ')) {
            await writeFile(call.values[0], good_payload)
            return { exitCode: 0, stdout: '', stderr: '' }
          }
          if (cmd0.startsWith('ssh ') && call.stdin.includes('mktemp -d')) {
            return { exitCode: 0, stdout: '.easytier.WinTmp9999\n', stderr: '' }
          }
          return { exitCode: 0, stdout: '', stderr: '' }
        }
      }
      await winOk(win_node, node_li, et_conf)
      expect(
        calls.find((c) => c.strings[0].startsWith('scp '))?.values[1]
      ).toBe('win-1:.easytier.WinTmp9999/easytier.zip')
      const win_script = calls.at(-1).stdin
      expect(win_script).toContain('ET_TMP_DIR=.easytier.WinTmp9999')
      expect(win_script).toContain('trap cleanup EXIT')
      expect(win_script).toContain('try { Expand-Archive')
      expect(win_script).toContain('finally { Remove-Item')
      expect(win_script).not.toContain('/tmp/easytier.zip')
      expect(win_script).not.toContain('/tmp/et-extract')

      // macInstall uses private mkdtemp extraction dir and cleans it up even when unzip fails.
      calls.length = 0
      let captured_mac_ext = ''
      globalThis.__opsEtTestStub = {
        calls,
        exec: async (call) => {
          const cmd0 = call.strings[0]
          if (cmd0.includes('--version')) {
            return { exitCode: 1, stdout: '', stderr: '' }
          }
          if (cmd0.startsWith('curl ')) {
            await writeFile(call.values[0], good_payload)
            return { exitCode: 0, stdout: '', stderr: '' }
          }
          if (cmd0.startsWith('unzip ')) {
            captured_mac_ext = call.values[1]
            expect(existsSync(captured_mac_ext)).toBe(true)
            return { exitCode: 2, stdout: '', stderr: 'unzip failed' }
          }
          return { exitCode: 0, stdout: '', stderr: '' }
        }
      }
      await expect(macOk(mac_node, node_li, et_conf)).rejects.toThrow(
        'unzip failed'
      )
      expect(captured_mac_ext).toContain('easytier-mac-')
      expect(existsSync(captured_mac_ext)).toBe(false)
    } finally {
      delete globalThis.__opsEtTestStub
      if (prev_xdg === undefined) delete env.XDG_CACHE_HOME
      else env.XDG_CACHE_HOME = prev_xdg
      await rm(cache_home, { recursive: true, force: true })
    }
  })
})
