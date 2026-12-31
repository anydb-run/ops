import { describe, expect, test } from 'bun:test'
import read from '@1-/read'
import CONF_HOST_LI from 'conf/HOST.js'
import CONF_ET from 'conf/net/easytier.js'
import { HOST_IPV4, HOST_IPV6, HOST_NAME } from 'lib/host/flat.js'
import {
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
