import { expect, test } from 'bun:test'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import read from '@1-/read'
import write from '@3-/write'

const HOST = 'node-a',
  IP = '192.0.2.10',
  PORT = 2202,
  JUMP = 'fixture',
  OLD = '22dce000-4321-4ffe-bbbf-f3d4d9650001',
  NEW = '22dce000-4321-4ffe-bbbf-f3d4d9650002',
  report = (os, id = NEW, name = HOST) => [os, id, name].join('\n') + '\n',
  sandbox = async (check) => {
    const dir = await mkdtemp(join(tmpdir(), 'nix-wait-boot-')),
      source = (file) => join(import.meta.dirname, '../nix/setup/lib', file),
      dest = (file) => join(dir, 'setup/lib', file)
    try {
      // Only redirect the clock in the isolated copy. No global module mocks.
      const script = await read(source('wait.js')),
        clock = "import { sleep } from 'bun'"
      expect(script).toContain(clock)
      write(
        dest('wait.js'),
        script.replace(
          clock,
          "import { sleep, performance } from '../../lib/ssh.js'"
        )
      )
      await copyFile(source('bootId.js'), dest('bootId.js'))
      write(
        join(dir, 'lib/ssh.js'),
        `
        let now = 0
        export const reply_li = [], call_li = [], delay_li = [],
          performance = { now: () => now },
          sleep = (delay) => {
            delay_li.push(delay)
            now += delay
          },
          sshReinstallForget = (...args) => call_li.push(args),
          sshBash = (...args) => {
            call_li.push(args)
            if (!reply_li.length) throw Error('unexpected SSH attempt')
            const [stdout, exitCode = 0, duration = 0] = reply_li.shift()
            now += duration
            return { stdout, exitCode }
          }
        `
      )
      const { waitBoot } = await import(dest('wait.js')),
        { reply_li, call_li, delay_li } = await import(join(dir, 'lib/ssh.js')),
        wait = (os, seconds) => waitBoot(IP, HOST, OLD, os, seconds, PORT, JUMP)
      await check(wait, reply_li, call_li, delay_li)
      expect(reply_li).toHaveLength(0)
      for (let i = 0; i < call_li.length; i += 2) {
        expect(call_li[i]).toEqual([IP, PORT])
        const [ip, probe, port, nothrow, jump] = call_li[i + 1]
        expect([ip, port, nothrow, jump]).toEqual([IP, PORT, true, JUMP])
        expect(probe).toContain('/etc/os-release')
        expect(probe).toContain('/proc/sys/kernel/random/boot_id')
        expect(probe).toContain('hostname')
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

test('waits through failed SSH, old boots, wrong OS, foreign hosts and extra output', () =>
  sandbox(async (wait, reply_li, call_li, delay_li) => {
    reply_li.push(
      [report('debian'), 255],
      [report('debian', OLD)],
      [report('nixos')],
      [report('debian', NEW, 'node-b')],
      ['debian\n' + NEW + '\n'],
      [report('debian') + 'extra\n'],
      [report('debian')]
    )
    expect(await wait('debian', 31)).toBe(NEW)
    expect(call_li).toHaveLength(14)
    expect(delay_li).toEqual(Array(6).fill(5000))
  }))

test('accepts a new NixOS boot from the selected host without delay', () =>
  sandbox(async (wait, reply_li, _, delay_li) => {
    reply_li.push([report('nixos')])
    expect(await wait('nixos', 1)).toBe(NEW)
    expect(delay_li).toEqual([])
  }))

test('rejects a malformed boot ID even from the matching host and OS', () =>
  sandbox(async (wait, reply_li) => {
    reply_li.push([report('debian', 'invalid')])
    await expect(wait('debian', 1)).rejects.toThrow('Invalid SSH boot ID')
  }))

test('limits retries to the remaining deadline and ignores late success', () =>
  sandbox(async (wait, reply_li, _, delay_li) => {
    reply_li.push([report('nixos', OLD)], [report('nixos', OLD), 0, 250])
    await expect(wait('nixos', 6)).rejects.toThrow('Timed out')
    expect(delay_li).toEqual([5000, 750])
    reply_li.push([report('debian'), 0, 1001])
    await expect(wait('debian', 1)).rejects.toThrow('Timed out')
    expect(delay_li).toEqual([5000, 750])
  }))
