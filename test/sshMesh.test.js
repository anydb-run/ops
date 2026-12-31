import { describe, expect, test } from 'bun:test'
import {
  ET_OS_LINUX_X64,
  ET_OS_MAC_ARM64,
  ET_OS_NIXOS,
  ET_OS_WIN_X64
} from 'lib/net/easytier.js'
import {
  MESH_MARKER_BEGIN,
  MESH_MARKER_END,
  hostsMerge,
  meshAliasSet,
  meshEntryLi,
  meshSshConfBuild,
  nodeAliasLi,
  sshConfigMerge
} from 'lib/net/sshMesh.js'
import {
  OS_LINUX,
  OS_MAC,
  OS_NIXOS,
  OS_WIN,
  osAdapterLoad,
  osFamilyDetect
} from '../nix/ssh/lib/os.js'

const SAMPLE_ET_NODES = [
  ['sea', '10.88.0.1', 1, ET_OS_LINUX_X64, '198.51.100.1', '', 'sea'],
  ['s1', '10.88.0.2', 1, ET_OS_LINUX_X64, '198.51.100.2', '', 's1'],
  [
    'c-us-01',
    '10.88.1.1',
    2,
    ET_OS_NIXOS,
    '198.51.100.10',
    '',
    '198.51.100.10'
  ],
  ['zm2', '10.88.10.1', 3, ET_OS_MAC_ARM64, '', '', 'local'],
  ['winyx', '10.88.10.2', 3, ET_OS_WIN_X64, '', '', 'winyx'],
  ['pj', '10.88.10.3', 3, ET_OS_LINUX_X64, '', '', 'pj']
]

describe('sshMesh merge helpers', () => {
  test('derives short aliases generically', () => {
    expect(nodeAliasLi('c-us-01')).toEqual(['c-us-01', 'c1'])
    expect(nodeAliasLi('c-us-12')).toEqual(['c-us-12', 'c12'])
    expect(nodeAliasLi('zm2')).toEqual(['zm2', 'm2'])
    expect(nodeAliasLi('s1')).toEqual(['s1'])
    expect(nodeAliasLi('winyx')).toEqual(['winyx'])
  })

  test('hostsMerge replaces stale unmarked entries, splits mixed lines, preserves comments, and is idempotent', () => {
    const mesh_li = meshEntryLi(SAMPLE_ET_NODES, new Map([['pj', 'winix']])),
      initial = [
        '# header comment',
        '127.0.0.1 localhost',
        '100.64.1.1 c1',
        '203.0.113.9 c-us-01',
        '1.2.3.4 foo c1 # mixed',
        MESH_MARKER_BEGIN,
        '10.88.0.99 sea',
        MESH_MARKER_END,
        ''
      ].join('\n'),
      once = hostsMerge(initial, mesh_li),
      twice = hostsMerge(once, mesh_li)

    expect(once).toContain('# header comment')
    expect(once).toContain('127.0.0.1 localhost')
    expect(once).not.toContain('100.64.1.1')
    expect(once).not.toContain('203.0.113.9')
    expect(once).not.toContain('10.88.0.99')
    expect(once).toContain('1.2.3.4 foo # mixed')
    expect(once).toContain('10.88.1.1 c-us-01 c1')
    expect(once).toContain('10.88.10.2 winyx')
    expect(once.match(new RegExp(MESH_MARKER_BEGIN, 'g'))?.length).toBe(1)
    expect(once.match(new RegExp(MESH_MARKER_END, 'g'))?.length).toBe(1)
    expect(twice).toBe(once)
  })

  test('hostsMerge preserves CRLF endings on Windows hosts files', () => {
    const mesh_li = meshEntryLi(SAMPLE_ET_NODES),
      win_in = '127.0.0.1 localhost\r\n172.16.0.54 windows10.microdone.cn\r\n',
      out = hostsMerge(win_in, mesh_li)
    expect(out).toContain('\r\n')
    expect(out.replaceAll('\r\n', '')).not.toContain('\n')
    expect(hostsMerge(out, mesh_li)).toBe(out)
  })

  test('sshConfigMerge prepends Include mesh.conf, drops stale managed Host blocks, preserves others, and is idempotent', () => {
    const mesh_li = meshEntryLi(SAMPLE_ET_NODES),
      alias_set = meshAliasSet(mesh_li),
      cur = [
        '# custom header',
        'Include ~/.ssh/ssh/*',
        'Include ~/.ssh/mesh.conf',
        '',
        'Host *',
        '  ServerAliveInterval 30',
        '',
        'Host c1',
        '  HostName 100.64.1.1',
        '  User root',
        '',
        'Host sea s1',
        '  HostName 1.1.1.1',
        '',
        'Host aws',
        '  HostName ss.xvc.wiki',
        '  User root',
        '',
        'Host atomgit.com',
        '  User git',
        ''
      ].join('\n'),
      once = sshConfigMerge(cur, alias_set),
      twice = sshConfigMerge(once, alias_set)

    expect(once.startsWith('Include mesh.conf\n')).toBe(true)
    expect(once.match(/Include .*mesh\.conf/g)?.length).toBe(1)
    expect(once).toContain('Include ~/.ssh/ssh/*')
    expect(once).toContain('Host *')
    expect(once).toContain('Host aws')
    expect(once).not.toContain('Host c1')
    expect(once).not.toContain('Host sea s1')
    expect(once).not.toContain('Host atomgit.com')
    expect(twice).toBe(once)
  })

  test('meshSshConfBuild sets Windows ControlMaster no, custom user, and atomgit.com', () => {
    const mesh_li = meshEntryLi(
        SAMPLE_ET_NODES,
        new Map([
          ['pj', 'winix'],
          ['zm2', 'z']
        ])
      ),
      conf = meshSshConfBuild(mesh_li)
    expect(conf).toContain('Host c-us-01 c1\n  HostName 10.88.1.1')
    expect(conf).toContain('Host pj\n  HostName 10.88.10.3\n  User winix')
    expect(conf).toContain('Host zm2 m2\n  HostName 10.88.10.1\n  User z')
    expect(conf).toContain('ControlMaster no\n  ControlPath none')
    expect(conf).toContain('  ProxyJump none')
    expect(conf).toContain('Host atomgit.com\n  HostName atomgit.com')
  })

  test('osFamilyDetect and dynamic osAdapterLoad satisfy uniform OS adapter interface', async () => {
    expect(osFamilyDetect('Linux', false)).toBe(OS_LINUX)
    expect(osFamilyDetect('Linux', true)).toBe(OS_NIXOS)
    expect(osFamilyDetect('MINGW64_NT-10.0-26300', false)).toBe(OS_WIN)
    expect(osFamilyDetect('MSYS_NT-10.0-26300-ARM64', false)).toBe(OS_WIN)
    expect(osFamilyDetect('Darwin', false)).toBe(OS_MAC)

    const [linux, nixos, win, mac] = await Promise.all([
      osAdapterLoad(OS_LINUX),
      osAdapterLoad(OS_NIXOS),
      osAdapterLoad(OS_WIN),
      osAdapterLoad(OS_MAC)
    ])

    for (const mod of [linux, nixos, win, mac]) {
      expect(typeof mod.OS_HOSTS_PATH).toBe('string')
      expect(typeof mod.OS_HOSTS_SKIP).toBe('string')
      expect(typeof mod.sshDirSh).toBe('function')
      expect(typeof mod.authKeySh).toBe('function')
      expect(typeof mod.keyWriteSh).toBe('function')
      expect(typeof mod.fileWriteSh).toBe('function')
      expect(typeof mod.hostsWriteSh).toBe('function')
    }

    expect(linux.hostsWriteSh('abc').join('\n')).toContain('sudo -n tee')
    expect(mac.hostsWriteSh('abc').join('\n')).toContain('sudo -n tee')
    expect(nixos.OS_HOSTS_SKIP).toBe('readonly(NixOS)')
    expect(nixos.hostsWriteSh('abc')).toEqual([])
    expect(nixos.authKeySh('pub').join('\n')).toContain(
      '/etc/ssh/authorized_keys.d/'
    )
    expect(win.OS_HOSTS_PATH).toBe('/c/Windows/System32/drivers/etc/hosts')
    expect(win.authKeySh('pub').join('\n')).toContain(
      'administrators_authorized_keys'
    )
    expect(win.keyWriteSh('k', 'p').join('\n')).toContain('icacls.exe')
  })
})
