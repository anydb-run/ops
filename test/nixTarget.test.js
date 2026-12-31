import { expect, test } from 'bun:test'
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import write from '@3-/write'
import { HOST_IPV4, HOST_IPV6, HOST_NAME, HOST_PORT } from 'lib/host/flat.js'
import {
  identityCheck,
  localGuard,
  targetCheck
} from '../nix/setup/lib/target.js'

const NAME = 'install-test-node',
  IP = '192.0.2.20',
  item = (name = NAME, ip = IP, ipv6 = '') => {
    const row = []
    row[HOST_NAME] = name
    row[HOST_IPV4] = ip
    row[HOST_IPV6] = ipv6
    row[HOST_PORT] = 22
    return row
  }

test('refuses local short names and addresses from any builder interface', () => {
  const check = localGuard('Builder.example', [
    '192.0.2.4',
    '198.51.100.12',
    '2001:db8:1::4'
  ])
  for (const name of ['builder', 'BUILDER.example', 'builder.other']) {
    expect(() => check(name, IP, 22)).toThrow('local host')
  }
  for (const ip of [
    '192.0.2.4',
    '198.51.100.12',
    '::ffff:198.51.100.12',
    '2001:0db8:1:0:0:0:0:0004',
    '127.0.0.1',
    '127.32.1.9',
    '::ffff:7f00:2',
    '::1',
    '0:0:0:0:0:0:0:1',
    '0.0.0.0',
    '::'
  ]) {
    expect(() => check(NAME, ip, 22)).toThrow('local host')
  }
  expect(() => check('builder-2', IP, 2200)).not.toThrow()
  expect(() => check(NAME, '2001:db8:1::40', 22)).not.toThrow()
})

test('uses the local identity for the whole batch, including later entries and IPv6', () => {
  const first = item(),
    second = item('install-test-second', '192.0.2.21', '2001:db8::21')
  expect(() => targetCheck([first, second])).not.toThrow()
  expect(() => targetCheck([first, second], undefined, true)).not.toThrow()
  expect(() => identityCheck(hostname(), IP, 22)).toThrow('local host')
  for (const last of [
    item(hostname().split('.')[0].toUpperCase() + '.example'),
    item('alias', '127.0.0.2'),
    item('alias', IP, '::1')
  ]) {
    expect(() => targetCheck([first, last])).toThrow('local host')
  }
})

test('checks the configured destination and the pre-flash address independently', () => {
  const first = item()
  expect(() => targetCheck([first], '192.0.2.44', false, [first])).not.toThrow()
  expect(() => targetCheck([item()], IP, true)).not.toThrow()
  expect(() => targetCheck([item()], '192.0.2.44', true)).toThrow('configured')
  expect(() => targetCheck([item()], '127.0.0.1')).toThrow('local host')
  expect(() => targetCheck([item()], '::ffff:127.0.0.1')).toThrow('local host')
  expect(() => targetCheck([item(NAME, '127.0.0.1')], IP)).toThrow('local host')
  expect(() => targetCheck([item(), item('second', '192.0.2.22')], IP)).toThrow(
    'one host'
  )
  for (const ip of ['', 'localhost', '127.1', '192.0.2.44/24', [IP, IP]]) {
    expect(() => targetCheck([item()], ip)).toThrow('Invalid')
  }
})

test('rejects invalid names and ports before invoking SSH', () => {
  for (const name of ['', 'bad name', 'bad\nname', '-node']) {
    expect(() => identityCheck(name, IP, 22)).toThrow('Invalid')
  }
  for (const port of [0, NaN, 22.5, 65536, '22']) {
    expect(() => identityCheck(NAME, IP, port)).toThrow('Invalid')
  }
})

// Load the production resolver in a standalone module tree with only fixture data.
test('empty keys never select the first host with a missing IPv6 address', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nix-target-')),
    copy = async (src, dest) => {
      const dst = join(dir, dest)
      await mkdir(dirname(dst), { recursive: true })
      await copyFile(join(import.meta.dirname, '..', src), dst)
    }
  try {
    await copy('nix/lib/host.js', 'host.js')
    for (const path of [
      'lib/host/flat.js',
      'lib/net/easytier.js',
      'lib/net/sshMesh.js'
    ])
      await copy(path, 'node_modules/' + path)
    for (const path of ['conf/HOST.js', 'conf/net/easytier.js'])
      write(join(dir, 'node_modules', path), 'export default []')
    const { hostByKey, hostLiResolve } = await import(join(dir, 'host.js')),
      first = item('a-test-01'),
      host_li = [first, item('second', '192.0.2.21', '2001:db8::21')]
    expect(hostLiResolve([], host_li)).toBe(host_li)
    expect(hostByKey('', host_li)).toBeUndefined()
    for (const key of ['', ' ', '\t', '\n']) {
      expect(() => hostLiResolve([key], host_li)).toThrow()
      expect(() => hostLiResolve(['second', key], host_li)).toThrow()
    }
    expect(hostLiResolve(['a1'], host_li)).toEqual([first])
    expect(() => targetCheck(hostLiResolve(['a1', IP], host_li))).toThrow(
      'Duplicate'
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('rejects repeated destructive targets by name or binary address', () => {
  const first = item(NAME, IP, '2001:db8::20')
  for (const other of [
    first,
    item(NAME.toUpperCase(), '192.0.2.21'),
    item('second', IP),
    item('second', '192.0.2.21', '::ffff:c000:214'),
    item('second', '192.0.2.21', '2001:0db8:0:0:0:0:0:20')
  ]) {
    expect(() => targetCheck([first, other])).toThrow('Duplicate')
    expect(() => targetCheck([first, other], undefined, true)).toThrow(
      'Duplicate'
    )
  }
})

test('a temporary address cannot select any other inventory host', () => {
  const first = item(NAME, IP, '2001:db8::20'),
    second = item('second', '192.0.2.21', '2001:db8::21'),
    host_li = [first, second]
  for (const ip of [
    '192.0.2.21',
    '::ffff:192.0.2.21',
    '2001:0db8:0:0:0:0:0:21'
  ]) {
    expect(() => targetCheck([first], ip, false, host_li)).toThrow(
      'another host'
    )
  }
  for (const ip of ['192.0.2.40', IP, '2001:db8::20', '2001:db8::40']) {
    expect(() => targetCheck([first], ip, false, host_li)).not.toThrow()
  }
  expect(() => targetCheck([first], '192.0.2.40')).toThrow('inventory')
  expect(() => targetCheck([first], '192.0.2.40', false, [second])).toThrow(
    'inventory'
  )
})
