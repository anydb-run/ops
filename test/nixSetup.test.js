import { describe, expect, test } from 'bun:test'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { env } from 'node:process'
import read from '@1-/read'
import nixGen, { GEN_SSH_PUB } from '../nix/lib/gen.js'
import { sshOptLi } from '../nix/lib/ssh.js'
import {
  contaboCloudInitMake,
  contaboDebianPick,
  contaboInstancePick
} from '../nix/setup/lib/contabo.js'

describe('nix setup helpers and skill doc', () => {
  test('sshOptLi adds -J jump host from arg or OPS_SSH_JUMP', () => {
    const prev = env.OPS_SSH_JUMP
    try {
      delete env.OPS_SSH_JUMP
      expect(sshOptLi()).not.toContain('-J')
      expect(sshOptLi('s1').slice(-2)).toEqual(['-J', 's1'])
      env.OPS_SSH_JUMP = 'sea'
      expect(sshOptLi().slice(-2)).toEqual(['-J', 'sea'])
      expect(sshOptLi('s1').slice(-2)).toEqual(['-J', 's1'])
    } finally {
      if (prev === undefined) delete env.OPS_SSH_JUMP
      else env.OPS_SSH_JUMP = prev
    }
  })

  test('contabo helpers pick matching instance and latest standard debian', () => {
    const inst_li = [
        {
          instanceId: 1,
          name: 'vmi1',
          displayName: 'c-us-01',
          ipConfig: { v4: { ip: '198.51.100.10' } }
        },
        {
          instanceId: 2,
          name: 'vmi2',
          displayName: 'other',
          ipConfig: { v4: { ip: '1.2.3.4' } }
        }
      ],
      img_li = [
        { imageId: 'a', name: 'debian-12-plesk' },
        { imageId: 'b', name: 'debian-12' },
        { imageId: 'c', name: 'debian-13' },
        { imageId: 'd', name: 'ubuntu-24.04' }
      ]
    expect(
      contaboInstancePick(inst_li, 'c-us-01', '198.51.100.10')?.instanceId
    ).toBe(1)
    expect(contaboInstancePick(inst_li, 'other', '1.2.3.4')?.instanceId).toBe(2)
    expect(contaboInstancePick(inst_li, 'c-us-01', '')).toBeUndefined()
    expect(contaboInstancePick(inst_li, 'missing', '1.2.3.4')).toBeUndefined()
    expect(contaboInstancePick(inst_li, 'c-us-01', '1.2.3.4')).toBeUndefined()
    expect(
      contaboInstancePick([...inst_li, inst_li[1]], 'other', '1.2.3.4')
    ).toBeUndefined()
    expect(contaboDebianPick(img_li)?.imageId).toBe('c')
    const cloud_init = contaboCloudInitMake('ssh-ed25519 AAAA test\n')
    expect(cloud_init).toContain('#cloud-config')
    expect(cloud_init).toContain('ssh-ed25519 AAAA test')
    expect(cloud_init).toContain('PermitRootLogin prohibit-password')
  })

  test('nixGen collects all conf/ssh/*.pub with id_ed25519.pub first', async () => {
    const out = await nixGen(),
      gen_pub = (await read(out[GEN_SSH_PUB])).trim().split('\n'),
      default_pub = (await read('./conf/ssh/id_ed25519.pub')).trim(),
      pub_name_li = (await readdir('./conf/ssh')).filter((name) =>
        name.endsWith('.pub')
      )
    expect(gen_pub[0]).toBe(default_pub)
    for (const name of pub_name_li) {
      const content = await read(join('./conf/ssh', name))
      for (const raw of content.split('\n')) {
        const line = raw.trim()
        if (line) expect(gen_pub).toContain(line)
      }
    }
    expect(new Set(gen_pub).size).toBe(gen_pub.length)
  })

  test('skill/nix.setup.md obeys skill.new.md formatting rules', async () => {
    const doc = await read('./skill/nix.setup.md')
    expect(doc).not.toContain('**')
    expect(doc).not.toContain('/Users/')
    expect(doc).toContain('../nix/setup/reset.js')
    expect(doc).toContain('../nix/setup/run.js')
    expect(doc).toContain('../nix/setup/verify.js')
  })
})
