import {
  DISK_RAW_CNT,
  DISK_RAW_SIZE,
  DISK_ROOT_SIZE,
  DISK_ESP_MIB,
  DISK_BOOT_MIB
} from 'lib/nix/DISK.js'
import { diskLayout } from '../nix/lib/disk/plan.js'
import { describe, expect, test } from 'bun:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm, symlink, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { env } from 'node:process'
import read from '@1-/read'
import write from '@3-/write'
import { sshOptLi } from '../nix/lib/ssh.js'
import {
  ROOT_SAMPLE_SH,
  rootVerify as verifyLayout
} from '../nix/setup/lib/rootVerify.js'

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

  test('reboot verification pins the host key without updating SSH history', () => {
    const previous = env.OPS_VERIFY_STRICT_HOSTS
    try {
      env.OPS_VERIFY_STRICT_HOSTS = '1'
      const options = sshOptLi()
      expect(options).toContain('StrictHostKeyChecking=yes')
      expect(options).toContain('UpdateHostKeys=no')
      expect(options).not.toContain('StrictHostKeyChecking=accept-new')
    } finally {
      if (previous === undefined) delete env.OPS_VERIFY_STRICT_HOSTS
      else env.OPS_VERIFY_STRICT_HOSTS = previous
    }
  })

  test('contabo helpers pick matching instance and latest standard debian', async () => {
    const { contaboCloudInitMake, contaboDebianPick, contaboInstancePick } =
        await import('../nix/setup/lib/contabo.js'),
      inst_li = [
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
    const cloud_init = contaboCloudInitMake('ssh-ed25519 AAAA test\n', 'node-a')
    expect(cloud_init).toContain('hostname: "node-a"')
    expect(() => contaboCloudInitMake('test', 'bad\nname')).toThrow()
    for (const name of ['x', 'x'.repeat(63)])
      expect(contaboCloudInitMake('test', name)).toContain(
        'hostname: "' + name + '"'
      )
    for (const name of ['x-', '-y', 'x'.repeat(64)])
      expect(() => contaboCloudInitMake('test', name)).toThrow()
    expect(cloud_init).toContain('#cloud-config')
    expect(cloud_init).toContain('ssh-ed25519 AAAA test')
    expect(cloud_init).toContain('PermitRootLogin prohibit-password')
  })

  test('nixGen collects all conf/ssh/*.pub with id_ed25519.pub first', async () => {
    const { default: nixGen, GEN_SSH_PUB } = await import('../nix/lib/gen.js'),
      out = await nixGen(),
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

describe('root expansion', () => {
  const rootVerify = (report, name, size, cnt, root, compact) =>
      verifyLayout(
        report,
        name,
        diskLayout([
          [DISK_RAW_CNT, cnt],
          [DISK_RAW_SIZE, size],
          [DISK_ROOT_SIZE, root],
          ...(compact
            ? [
                [DISK_ESP_MIB, 128],
                [DISK_BOOT_MIB, 512]
              ]
            : [])
        ])
      ),
    gib = 2 ** 30,
    pe = 16 * 2 ** 20,
    sample = (root = 50 * gib, free = 0) =>
      [
        'host=test-vm',
        'grow=active',
        'grow_result=success',
        'arch=x86_64',
        'efi_fallback=BOOTX64.EFI',
        'sector_bytes=512',
        'p1_bytes=1048576',
        'p2_bytes=134217728',
        'p3_bytes=536870912',
        'esp_version=FAT32',
        'boot_free=134217728',
        'generation_bytes=134217728',
        'efi_free=10485760',
        'efi_bytes=10485760',
        'partition=4',
        'tail_sectors=33',
        'part_bytes=' + (100 * gib + 2 ** 20 + pe - 512),
        'pv_bytes=' + 100 * gib,
        'pe_bytes=' + pe,
        'pe_start=' + 2 ** 20,
        'pe_count=6400',
        'pv_count=1',
        'vg_free_count=' + free,
        'lv_anydb_raw0=' + 25 * gib,
        'lv_anydb_raw1=' + 25 * gib,
        'raw0_bytes=' + 25 * gib,
        'raw1_bytes=' + 25 * gib,
        'lv_root=' + root,
        'root_device_bytes=' + root,
        'btrfs_bytes=' + root,
        'fs_block_bytes=4096'
      ].join('\n'),
    verify = (report, cap = '') =>
      rootVerify(report, 'test-vm', '25G', 2, cap, true)

  test('accepts two 25G volumes and all remaining extents in root', () => {
    expect(() => verify(sample())).not.toThrow()
    expect(() => verify(sample(49 * gib, 64))).toThrow('lv_root')
    expect(() => verify(sample(30 * gib, 1280), '30G')).not.toThrow()
    expect(() => verify(sample(30 * gib, 0), '30G')).toThrow('vg_free_count')
    expect(() => verify(sample(), '30G')).toThrow('lv_root')
  })

  test('keeps the original boot layout for other hosts', () => {
    const original = sample()
      .replace('p2_bytes=134217728', 'p2_bytes=268435456')
      .replace('p3_bytes=536870912', 'p3_bytes=1073741824')
    expect(() =>
      rootVerify(original, 'test-vm', '25G', 2, '', false)
    ).not.toThrow()
    expect(() => verify(original)).toThrow('p2_bytes')
    expect(() => rootVerify(sample(), 'test-vm', '25G', 2, '', false)).toThrow(
      'p2_bytes'
    )
  })

  test('rejects stale or partial observations at each layer', () => {
    for (const [key, val] of [
      ['host', 'other'],
      ['grow', 'activating'],
      ['grow_result', 'exit-code'],
      ['sector_bytes', 4096],
      ['p1_bytes', 0],
      ['p2_bytes', 256 * 2 ** 20],
      ['p3_bytes', gib],
      ['esp_version', 'FAT16'],
      ['generation_bytes', 134217729],
      ['boot_free', 0],
      ['efi_bytes', 10485761],
      ['efi_free', 0],
      ['partition', 3],
      ['tail_sectors', 2082],
      ['tail_sectors', -1],
      ['pv_count', 2],
      ['part_bytes', 100 * gib + 2 ** 20 + pe],
      ['part_bytes', 100 * gib],
      ['pe_count', 6399],
      ['vg_free_count', 1],
      ['lv_anydb_raw0', 24 * gib],
      ['lv_anydb_raw1', 26 * gib],
      ['raw0_bytes', 24 * gib],
      ['raw1_bytes', 26 * gib],
      ['root_device_bytes', 49 * gib],
      ['btrfs_bytes', 50 * gib - 4096],
      ['btrfs_bytes', 50 * gib + 4096],
      ['btrfs_bytes', ''],
      ['pe_bytes', 0]
    ]) {
      const report = sample().replace(
        new RegExp('^' + key + '=.*$', 'm'),
        key + '=' + val
      )
      expect(() => verify(report)).toThrow()
    }
    expect(() => verify(sample() + '\nlv_extra=1')).toThrow('LV count')
    expect(() => verify(sample() + '\nlv_root=1')).toThrow('Duplicate')
    expect(() => verify(sample().replace('lv_anydb_raw1=', 'other='))).toThrow(
      'LV count'
    )
  })

  test('retains single raw LV and non-LVM root verification', () => {
    const single = sample(75 * gib)
        .replace('lv_anydb_raw0=', 'lv_anydb_raw=')
        .replace('raw0_bytes=', 'raw_bytes=')
        .replace(/^raw1_bytes=.*$/m, '')
        .replace(/^lv_anydb_raw1=.*$/m, ''),
      plain = sample()
        .replace(/^(?:lv_|pv_|pe_|vg_|raw).*$/gm, '')
        .replace(/^part_bytes=.*$/m, 'part_bytes=' + 50 * gib)
    expect(() =>
      rootVerify(single, 'test-vm', '25G', 1, '', true)
    ).not.toThrow()
    expect(() => rootVerify(plain, 'test-vm', '', 0, '', true)).not.toThrow()
    expect(() => verify(plain)).toThrow('pv_count')
    expect(() => rootVerify(single, 'test-vm', '', 0, '', true)).toThrow(
      'layout'
    )
  })

  test('accepts the old ARM64 GPT layout through the last usable block', () => {
    const arm = sample()
        .replace(/^(?:lv_|pv_|pe_|vg_|raw).*$/gm, '')
        .replace(/^part_bytes=.*$/m, 'part_bytes=' + 50 * gib)
        .replace('arch=x86_64', 'arch=aarch64')
        .replace('BOOTX64.EFI', 'BOOTAA64.EFI')
        .replace('p2_bytes=134217728', 'p2_bytes=268435456')
        .replace('p3_bytes=536870912', 'p3_bytes=1073741824')
        .replace('sector_bytes=512', 'sector_bytes=4096')
        .replace('tail_sectors=33', 'tail_sectors=2081'),
      check = (report) => rootVerify(report, 'test-vm', '', 0, '', false)
    expect(() => check(arm)).not.toThrow()
    expect(() => check(arm.replace('BOOTAA64', 'BOOTX64'))).toThrow(
      'efi_fallback'
    )
    expect(() => check(arm.replace('2081', '2082'))).toThrow('partition')
    expect(() =>
      check(
        arm.replace(/^btrfs_bytes=.*$/m, 'btrfs_bytes=' + (50 * gib - 4096))
      )
    ).toThrow('Btrfs')
  })

  test('fails a sample even if the command prints valid output first', () => {
    const boundary = ROOT_SAMPLE_SH.indexOf('timeout 90')
    expect(boundary).toBeGreaterThan(0)
    const bash = Bun.which('bash') ?? 'bash',
      helper = ROOT_SAMPLE_SH.slice(0, boundary),
      run = (cmd) =>
        spawnSync(bash, ['--noprofile', '--norc', '-s'], {
          input: helper + cmd + '\necho done',
          env: { PATH: `${dirname(bash)}:/usr/bin:/bin` }
        }).status
    expect(run('sample test printf 1024')).toBe(0)
    expect(run('sample test printf ""')).not.toBe(0)
    expect(run('fault() { echo 42; return 5; }; sample test fault')).toBe(5)
    expect(
      run('fault() { echo 42; return 6; }; sample test lvm_value fault')
    ).toBe(6)
    expect(
      run(
        'btrfs() { echo "Device size: 42"; return 7; }; sample test btrfs_size'
      )
    ).toBe(7)
    expect(
      run('df() { echo header; echo 42; return 8; }; sample test available /')
    ).toBe(8)
  })

  test('limits growth wait and collects only metadata for raw volumes', () => {
    execFileSync('bash', ['-n'], { input: ROOT_SAMPLE_SH })
    expect(ROOT_SAMPLE_SH).toContain('timeout 90')
    expect(ROOT_SAMPLE_SH).toContain('btrfs filesystem usage -b /')
    expect(ROOT_SAMPLE_SH).toContain('--readonly --nohints --devices "$part"')
    const esp_probe = 'blkid -p -s VERSION -o value "$esp"'
    expect(ROOT_SAMPLE_SH).toContain(esp_probe)
    expect(ROOT_SAMPLE_SH.replace(esp_probe, '')).not.toMatch(
      /blkid|head -c|\bdd\b|lvextend|pvresize|filesystem resize/
    )
  })

  test('samples alias metadata without falling back to a different device', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nix-volume-')),
      path = (name) => join(dir, name),
      helper = ROOT_SAMPLE_SH.slice(0, ROOT_SAMPLE_SH.indexOf('timeout 90'))
        .replaceAll('/dev/', './dev/')
        .replaceAll('/sys/', './sys/'),
      run = (mode = 'anydb:anydb:660') =>
        spawnSync(Bun.which('bash'), ['--noprofile', '--norc', '-s'], {
          input:
            helper +
            `
readlink() {
  [[ "$1" == -e && "$2" == ./dev/vg0/anydb_raw0 ]] || return 1
  echo ./dev/dm-5
}
stat() {
  [[ "$*" == '-L -c %U:%G:%a ./dev/anydb/raw0' ]] || return 1
  echo '${mode}'
}
raw_aliases
echo done`,
          cwd: dir,
          env: { PATH: './no-external-tools' },
          encoding: 'utf8'
        })
    try {
      await mkdir(path('dev/anydb'), { recursive: true })
      await mkdir(path('dev/vg0'))
      write(path('dev/dm-5'), '')
      write(path('dev/dm-6'), '')
      write(path('sys/class/block/dm-5/dm/name'), 'vg0-anydb_raw0\n')
      await symlink('../dm-5', path('dev/vg0/anydb_raw0'))
      expect(run().stdout).toBe('done\n')
      const alias = path('dev/anydb/raw0')
      for (const target of ['../dm-6', '../missing']) {
        await symlink(target, alias)
        const result = run()
        expect(result.status).toBe(1)
        expect(result.stderr).toContain('Wrong raw alias')
        await unlink(alias)
      }
      await symlink('../dm-5', alias)
      expect(run('root:disk:660').stdout).toContain('raw0_dev=root:disk:660')
      expect(run().stdout).toBe(
        'raw0_dev=anydb:anydb:660\nraw0_alias=./dev/vg0/anydb_raw0\ndone\n'
      )
      write(path('sys/class/block/dm-5/dm/name'), 'vg0-anydb_raw1\n')
      expect(run().stderr).toContain('Wrong LV')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
