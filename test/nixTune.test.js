import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import read from '@1-/read'
import write from '@3-/write'

const shellRun = (cmd, cwd, success = true) => {
    const { exitCode, stderr } = Bun.spawnSync(['bash', '-c', cmd], { cwd })
    expect(exitCode, stderr.toString()).toBe(success ? 0 : 1)
  },
  sandbox = async (run) => {
    const dir = await mkdtemp(join(tmpdir(), 'nix-tune-'))
    try {
      await run(dir)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

for (const [ram, cpu, ceiling, jobs, cores] of [
  [1024, 0, 8, 1, 1],
  [4096, 8, 16, 1, 4],
  [8192, 6, 32, 1, 6],
  [24576, 8, 64, 1, 8],
  [32768, 96, 64, 2, 16]
]) {
  test(
    'sizes socket ceilings and builds without changing TCP defaults for ' +
      ram +
      ' MiB and ' +
      cpu +
      ' CPUs',
    async () => {
      const script = (await read('./nix/mod/tune.sh'))
        .replaceAll('/proc/', './proc/')
        .replaceAll('/run/', './run/')
      await sandbox(async (dir) => {
        const path = (name) => join(dir, 'proc/sys', name),
          run = () =>
            shellRun(
              `NOFILE=4194304
             CT_BUCKETS=16384
             mkdir -p run proc/sys/net/core/rmem_max
             nproc() { echo ${cpu}; }
             df() { echo '  8192M'; }
             mv() { command mv -f "$2" "$3"; }
             ${script}`,
              dir
            )
        write(join(dir, 'proc/meminfo'), 'MemTotal: ' + ram * 1024 + ' kB\n')
        write(path('net/ipv4/tcp_rmem'), '4096 131072 6291456\n')
        write(path('net/core/wmem_max'), '134217728\n')
        write(path('net/netfilter/nf_conntrack_buckets'), '16384\n')
        write(path('net/netfilter/nf_conntrack_max'), '16384\n')
        write(path('vm/dirty_bytes'), '0\n')
        write(path('vm/dirty_background_bytes'), '0\n')
        run()
        run()
        expect((await read(path('net/ipv4/tcp_rmem'))).trim()).toBe(
          '4096 131072 ' + ceiling * 1048576
        )
        expect((await read(path('net/core/wmem_max'))).trim()).toBe('134217728')
        expect(
          (await read(path('net/netfilter/nf_conntrack_max'))).trim()
        ).toBe('65536')
        const max = path('net/netfilter/nf_conntrack_max'),
          count = path('net/netfilter/nf_conntrack_count')
        write(max, '131072\n')
        run()
        expect(Number(await read(max))).toBe(131072)
        write(count, '20000\n')
        run()
        expect(Number(await read(max))).toBe(131072)
        write(count, '100\n')
        run()
        run()
        expect(Number(await read(max))).toBe(65536)
        write(max, '140000\n')
        run()
        expect(Number(await read(max))).toBe(140000)
        expect(Number(await read(path('vm/dirty_bytes')))).toBe(
          Number(await read(path('vm/dirty_background_bytes'))) * 4
        )
        const conf = await read(join(dir, 'run/nix-tune.conf'))
        expect(conf).toContain('max-jobs = ' + jobs + '\n')
        expect(conf).toContain('cores = ' + cores + '\n')
        write(join(dir, 'proc/meminfo'), 'MemTotal: 0 kB\n')
        run()
        expect(await read(join(dir, 'run/nix-tune.conf'))).toBe(conf)
      })
    }
  )
}

test('atomically replaces nftables peer sets and clears stale IPv6 grants', async () => {
  const script = await read('./nix/soft/anydb/peer.sh')
  await sandbox(async (dir) => {
    const run = (peer, extra_env = '') =>
      shellRun(
        `nft() { cat >nft.conf; }
         PEERS_V4=192.0.2.1
         PEERS_V6=${peer}
         PORTS="9000 9001"
         ${extra_env}
         ${script}`,
        dir
      )
    run('2001:db8::1')
    const with_v6 = await read(join(dir, 'nft.conf'))
    expect(with_v6).toContain('table inet anydb_peers')
    expect(with_v6).toContain('delete table inet anydb_peers')
    expect(with_v6).toContain('flags interval')
    expect(with_v6).toContain('auto-merge')
    expect(with_v6).toContain('elements = { 192.0.2.1 }')
    expect(with_v6).toContain('elements = { 2001:db8::1 }')
    expect(with_v6).toContain('elements = { 9000, 9001 }')
    expect(with_v6).toContain(
      'ip saddr @peers_v4 tcp dport @ports meta mark set 0x616e6462 accept'
    )
    expect(with_v6).toContain(
      'ip6 saddr @peers_v6 udp dport @ports meta mark set 0x616e6462 accept'
    )

    run('')
    const cleared_v6 = await read(join(dir, 'nft.conf'))
    expect(cleared_v6).toContain(
      'set peers_v6 {\n    type ipv6_addr\n    flags interval\n    auto-merge\n  }'
    )
    expect(cleared_v6).not.toContain('2001:db8::1')

    for (const v4 of ['10.0.0.1', '10.0.0.0/24']) {
      run('', `PEERS_V4=${v4}`)
      expect(await read(join(dir, 'nft.conf'))).toContain(
        `elements = { ${v4} }`
      )
    }
    for (const v6 of ['2001:db8::1', '2001:db8::/32', '::1']) {
      run(v6)
      expect(await read(join(dir, 'nft.conf'))).toContain(
        `elements = { ${v6} }`
      )
    }

    for (const v4 of ['256.0.0.1', '01.0.0.1', '10.0.0.1/33', '10.0.0.1/08']) {
      expect(() => run('', `PEERS_V4=${v4}`)).toThrow()
    }
    for (const v6 of [
      'not-an-ip',
      '2001:db8::1/129',
      '2001:db8::1/08',
      '2001:::1',
      '2001:db8::1::2',
      '2001:db800::1',
      '1:2:3:4:5:6:7',
      '1:2:3:4:5:6:7::8',
      '1:2:3:4:5:6:7:8:9'
    ]) {
      expect(() => run(v6)).toThrow()
    }
    expect(() => run('', 'PORTS=70000')).toThrow()
  })
})

test('only probes an unresolved router on the configured uplink', async () => {
  const script = (await read('./nix/boot/neighbor.sh')).replaceAll(
    '/sys/class/net/',
    './'
  )
  for (const [mac, state, probe, issue = 'ok'] of [
    ['02:00:00:00:00:01', 'FAILED', true],
    ['02:00:00:00:00:01', 'INCOMPLETE', true],
    ['02:00:00:00:00:01', 'INCOMPLETE', false, 'pending'],
    ['02:00:00:00:00:01', 'REACHABLE', false],
    ['02:00:00:00:00:01', 'STALE', false],
    ['02:00:00:00:00:02', 'FAILED', false],
    ...['missing', 'ra', 'multi', 'moved', 'learned'].map((issue) => [
      '02:00:00:00:00:01',
      'FAILED',
      false,
      issue
    ])
  ]) {
    await sandbox(async (dir) => {
      write(join(dir, 'eth0/address'), mac + '\n')
      write(join(dir, 'calls'), '')
      shellRun(
        `set -e
         GATEWAY=fe80::1
         UPLINK_MAC=02:00:00:00:00:01
         ROUTER_MAC=02:00:00:00:00:03
         sleep() { :; }
         ping() { echo ping >> calls; return 1; }
         timeout() { shift; "$@"; }
         issue=${issue}
         ip() {
           case "$2 $3" in
             "route show")
               if [[ $issue == multi ]]; then echo 'default via fe80::2 dev eth0 proto static'; fi
               if [[ $issue == ra ]]; then echo 'default via fe80::1 dev eth0 proto ra'
               elif [[ $issue == moved && -e seen ]]; then echo 'default via fe80::2 dev eth0 proto static'
               else echo 'default via fe80::1 dev eth0 proto static'; fi ;;
             "monitor neigh") if [[ $issue != pending ]]; then echo 'fe80::1 dev eth0 FAILED'; fi ;;
             "-o addr") if [[ $issue != missing ]]; then echo ready; fi ;;
             "neigh show")
               if [[ $issue == learned && -e seen ]]; then echo 'fe80::1 lladdr 02:00:00:00:00:04 router REACHABLE'
               else echo 'fe80::1 ${state}'; fi
               : > seen ;;
             *) echo "$*" >> calls; return 1 ;;
           esac
         }
         ${script}`,
        dir
      )
      expect((await read(join(dir, 'calls'))).trim()).toBe(
        probe
          ? '-6 neigh change fe80::1 dev eth0 lladdr 02:00:00:00:00:03 nud probe router'
          : ''
      )
    })
  }
})

test('keeps kernel compiler experiments out of the boot profile', async () => {
  const boot = await read('./nix/boot/default.nix'),
    flake = await read('./nix/flake.nix'),
    variants = await read('./nix/kernel/variant_li.nix')
  expect(boot).toContain(
    'linuxPackagesFor (import ../kernel { inherit pkgs; })'
  )
  expect(boot).not.toContain('variant_li.nix')
  expect(flake).toContain('guest-kernel = import ./kernel { inherit pkgs; }')
  expect(flake).toContain('import ./kernel/variant_li.nix')
  for (const name of ['tuned', 'cpu64', 'thinlto']) {
    expect(variants).toContain('guest-kernel-' + name + ' =')
  }
  expect(variants).toContain('KCFLAGS=-mtune=')
  expect(variants).not.toMatch(/-m(arch|cpu)=/)
  expect(variants).toContain('NR_CPUS=64')
  expect(variants).toContain('LTO_CLANG_THIN=y')
})

test('tunes RPS only on single-queue virtio_net NICs', async () => {
  const script = (await read('./nix/mod/tune.sh'))
    .replaceAll('/proc/', './proc/')
    .replaceAll('/run/', './run/')
  await sandbox(async (dir) => {
    const net_dir = join(dir, 'net'),
      q0_rps = join(net_dir, 'ens18/queues/rx-0/rps_cpus'),
      q0_cnt = join(net_dir, 'ens18/queues/rx-0/rps_flow_cnt'),
      mq_rps = join(net_dir, 'enp7s0/queues/rx-0/rps_cpus'),
      flow_ent = join(dir, 'proc/sys/net/core/rps_sock_flow_entries')
    write(q0_rps, '0\n')
    write(q0_cnt, '0\n')
    write(mq_rps, '0\n')
    write(join(net_dir, 'enp7s0/queues/rx-1/rps_cpus'), '0\n')
    write(flow_ent, '0\n')
    write(join(dir, 'proc/meminfo'), 'MemTotal: 8388608 kB\n')
    shellRun(
      `mkdir -p net/ens18/device net/enp7s0/device drv/virtio_net
       ln -s ../../../drv/virtio_net net/ens18/device/driver
       ln -s ../../../drv/virtio_net net/enp7s0/device/driver
       NOFILE=4194304
       SYS_NET_DIR=./net
       nproc() { echo 8; }
       df() { echo 10000M; }
       ${script}`,
      dir
    )
    expect((await read(q0_rps)).trim()).toBe('ff')
    expect((await read(q0_cnt)).trim()).toBe('4096')
    expect((await read(mq_rps)).trim()).toBe('0')
    expect((await read(flow_ent)).trim()).toBe('32768')
  })
})

// Model counts in the image's 16 MiB extents. State survives the next boot.
const GROW_MOCK = `
  basename_bin=$(command -v basename)
  tr_bin=$(command -v tr)
  PATH=./no-external-tools
  basename() { "$basename_bin" "$@"; }
  tr() { "$tr_bin" "$@"; }
  findmnt() {
    [[ $* == '-nro SOURCE -t btrfs -M / --nofsroot' ]] || return 1
    if [[ -n $RAW_LV_SIZE ]]; then echo ./root; else echo ./sda4; fi
  }
  pvs() {
    [[ $* == '--noheadings -o pv_name -S vg_name=vg0' ]] || return 1
    echo '  /dev/sda4 '
  }
  readlink() {
    case "$*" in
      '-e /dev/sda4') echo /dev/sda4 ;;
      '-e ./rootlabel') echo ./sda4 ;;
      *) return 1 ;;
    esac
  }
  lsblk() {
    case "$*" in
      '-dnro PKNAME /dev/sda4'|'-dnro PKNAME ./sda4') echo sda ;;
      '-dnro TYPE,PTTYPE /dev/sda') echo 'disk gpt' ;;
      *) return 1 ;;
    esac
  }
  sgdisk() { echo "sgdisk $*" >> calls; }
  growpart() {
    echo "growpart $*" >> calls
    echo $(( $(<sys/block/sda/size) - $(<sys/block/sda4/start) - 33 )) > sys/block/sda4/size
  }
  pvresize() {
    echo "pvresize $*" >> calls
    echo $(( $(<free_pe) + $(<new_pe) )) > free_pe
    echo 0 > new_pe
  }
  lvs() {
    [[ $* == '--noheadings --units b --nosuffix -o lv_size vg0/'* ]] || return 1
    local file=\${7#vg0/}
    [[ -f $file ]] || return 1
    echo "  $(( $(<"$file") * 16777216 ))"
  }
  vgs() {
    local file count=1
    for file in anydb_raw*; do
      if [[ -f $file ]]; then count=$(( count + 1 )); fi
    done
    [[ $* == '--noheadings --units b --nosuffix -o vg_extent_size,vg_free_count,lv_count vg0' ]] || return 1
    echo "  16777216  $(<free_pe)  $count "
  }
  lvextend() {
    echo "lvextend $*" >> calls
    local file=\${3##*/} before delta
    before=$(<"$file")
    case "$1 $2" in
      '-L '*G) delta=$(( \${2%G} * 64 - before )) ;;
      '-L '*M) delta=$(( (\${2%M} + 15) / 16 - before )) ;;
      '-l +100%FREE') delta=$(<free_pe) ;;
      *) return 1 ;;
    esac
    (( delta > 0 && delta <= $(<free_pe) )) || return 1
    echo $(( before + delta )) > "$file"
    echo $(( $(<free_pe) - delta )) > free_pe
  }
  btrfs() { echo "btrfs $*" >> calls; }
`,
  GROW_PV = 'pvresize /dev/sda4',
  GROW_ROOT = 'lvextend -l +100%FREE ./root',
  GROW_FS = 'btrfs filesystem resize max /',
  growSandbox = async (raw_li, root, free, extra, check) => {
    const script = (await read('./nix/boot/grow.sh'))
      .replaceAll('/sys/class/block/', './sys/block/')
      .replaceAll('/dev/vg0/root', './root')
      .replaceAll('/dev/disk/by-label/NIXOS', './rootlabel')
    await sandbox(async (dir) => {
      const put = (name, num) => write(join(dir, name), num + '\n'),
        count = async (name) => Number(await read(join(dir, name))),
        boot = async (override = '', success = true) => {
          write(join(dir, 'calls'), '')
          shellRun(
            GROW_MOCK +
              '\nRAW_LV_SIZE=' +
              (raw_li.length ? '25G' : '') +
              '\nROOT_LV_SIZE=\nMIN_ROOT_SIZE=\nRAW_LV_CNT=' +
              raw_li.length +
              '\n' +
              override +
              '\n' +
              script,
            dir,
            success
          )
          return (await read(join(dir, 'calls')))
            .trim()
            .split('\n')
            .filter(Boolean)
        },
        start = 2623488,
        size =
          (raw_li.length ? 2048 : 0) +
          raw_li.reduce((sum, pe) => sum + pe, root + free) * 32768
      put('sys/block/sda4/partition', 4)
      put('sys/block/sda4/start', start)
      put('sys/block/sda4/size', size)
      put('sys/block/sda/size', start + size + extra * 32768 + 33)
      put('root', root)
      if (!raw_li.length) put('sda4', 0)
      put('free_pe', free)
      put('new_pe', extra)
      raw_li.forEach((pe, idx) => {
        if (pe) put('anydb_raw' + (raw_li.length === 1 ? '' : idx), pe)
      })
      await check(boot, count)
    })
  }

test('grows both 25 GiB LVs before giving all other extents to root and reboots cleanly', async () => {
  await growSandbox([1, 1], 256, 0, 8192, async (boot, count) => {
    expect(await boot()).toEqual([
      'sgdisk -e /dev/sda',
      'growpart --fudge 0 /dev/sda 4',
      GROW_PV,
      'lvextend -L 25G /dev/vg0/anydb_raw0',
      'lvextend -L 25G /dev/vg0/anydb_raw1',
      GROW_ROOT,
      GROW_FS
    ])
    expect(await count('anydb_raw0')).toBe(1600)
    expect(await count('anydb_raw1')).toBe(1600)
    expect(await count('root')).toBe(5250)
    expect(await count('free_pe')).toBe(0)
    expect(await boot()).toEqual([GROW_PV, GROW_FS])
  })
})

test('resumes between partition and PV resize and between the two raw extensions', async () => {
  await growSandbox([1, 1], 256, 0, 8192, async (boot, count) => {
    expect(await boot('pvresize() { return 1; }', false)).toEqual([
      'sgdisk -e /dev/sda',
      'growpart --fudge 0 /dev/sda 4'
    ])
    expect(await boot()).toContain(GROW_ROOT)
    expect(await count('root')).toBe(5250)
  })
  await growSandbox([1600, 1], 5760, 2048, 0, async (boot, count) => {
    expect(await boot()).toEqual([
      GROW_PV,
      'lvextend -L 25G /dev/vg0/anydb_raw1',
      GROW_ROOT,
      GROW_FS
    ])
    expect(await count('root')).toBe(6209)
  })
})

test('preserves larger raw LVs, keeps an explicit root cap and fills uncapped roots', async () => {
  await growSandbox([4800, 4800], 256, 6000, 0, async (boot, count) => {
    expect(await boot('ROOT_LV_SIZE=90G')).toEqual([
      GROW_PV,
      'lvextend -L 90G ./root',
      GROW_FS
    ])
    expect(await count('root')).toBe(5760)
    expect(await count('free_pe')).toBe(496)
    expect(await boot('ROOT_LV_SIZE=90G')).toEqual([GROW_PV, GROW_FS])
    expect(await boot()).toEqual([GROW_PV, GROW_ROOT, GROW_FS])
    expect(await count('anydb_raw0')).toBe(4800)
    expect(await count('anydb_raw1')).toBe(4800)
  })
  await growSandbox([4800], 6400, 1024, 0, async (boot, count) => {
    expect(await boot()).toEqual([GROW_PV, GROW_ROOT, GROW_FS])
    expect(await count('anydb_raw')).toBe(4800)
    expect(await count('root')).toBe(7424)
  })
  await growSandbox([1], 128, 6400, 0, async (boot) => {
    expect(await boot('RAW_LV_SIZE=50G')).toEqual([
      GROW_PV,
      'lvextend -L 50G /dev/vg0/anydb_raw',
      GROW_ROOT,
      GROW_FS
    ])
  })
})

test('rejects a mismatched root, ambiguous PV and incomplete partition growth', async () => {
  await growSandbox([1, 1], 256, 0, 8192, async (boot) => {
    expect(await boot('findmnt() { echo ./free_pe; }', false)).toEqual([])
    expect(
      await boot('pvs() { echo /dev/sda4; echo /dev/sdb4; }', false)
    ).toEqual([])
    expect(await boot('growpart() { return 0; }', false)).toEqual([
      'sgdisk -e /dev/sda'
    ])
  })
})

test('rejects missing volumes and unaffordable layouts before any LV grows', async () => {
  await growSandbox([1, 0], 256, 8192, 0, async (boot) => {
    expect(await boot('', false)).toEqual([GROW_PV])
  })
  await growSandbox([1, 1], 256, 3197, 0, async (boot) => {
    expect(await boot('', false)).toEqual([GROW_PV])
  })
  await growSandbox([1, 1], 256, 8192, 0, async (boot) => {
    expect(await boot('ROOT_LV_SIZE=90G', false)).toEqual([GROW_PV])
    expect(await boot('vgs() { echo invalid; }', false)).toEqual([GROW_PV])
    expect(await boot('lvextend() { return 0; }', false)).toEqual([GROW_PV])
  })
})

test('reserves the root minimum before extending any raw LV', async () => {
  await growSandbox([1536, 1536], 256, 256, 0, async (boot, count) => {
    for (const floor of ['16G', '6145M', 'invalid']) {
      const calls = await boot('MIN_ROOT_SIZE=' + floor, false)
      expect(calls.every((call) => call === GROW_PV)).toBe(true)
      expect(await count('anydb_raw0')).toBe(1536)
      expect(await count('anydb_raw1')).toBe(1536)
      expect(await count('root')).toBe(256)
      expect(await count('free_pe')).toBe(256)
    }
    expect(await boot('MIN_ROOT_SIZE=6G')).toContain(GROW_ROOT)
    expect(await count('root')).toBe(384)
    expect(await boot('MIN_ROOT_SIZE=6G')).toEqual([GROW_PV, GROW_FS])
  })
  await growSandbox([1536], 256, 832, 0, async (boot, count) => {
    const changed = `MIN_ROOT_SIZE=16G
      vgs() {
        if [[ $(<anydb_raw) == 1600 ]]; then echo 767 > free_pe; fi
        echo " 16777216 $(<free_pe) 2"
      }`
    expect(await boot(changed, false)).toEqual([
      GROW_PV,
      'lvextend -L 25G /dev/vg0/anydb_raw'
    ])
    expect(await count('root')).toBe(256)
  })
})

test('checks the whole LV set and rounds the root cap and minimum to extents', async () => {
  await growSandbox([1, 1, 1], 256, 8192, 0, async (boot, count) => {
    expect(await boot('RAW_LV_CNT=2', false)).toEqual([GROW_PV])
    expect(await count('free_pe')).toBe(8192)
  })
  await growSandbox([1, 0], 256, 8192, 0, async (boot) => {
    expect(await boot('echo 1 > anydb_raw2', false)).toEqual([GROW_PV])
  })
  await growSandbox(Array(16).fill(1600), 256, 800, 0, async (boot, count) => {
    const cap = 'ROOT_LV_SIZE=16383M\nMIN_ROOT_SIZE=16G'
    expect(await boot('ROOT_LV_SIZE=15G\nMIN_ROOT_SIZE=16G', false)).toEqual([
      GROW_PV
    ])
    expect(await boot(cap)).toEqual([
      GROW_PV,
      'lvextend -L 16383M ./root',
      GROW_FS
    ])
    expect(await count('root')).toBe(1024)
    expect(await count('free_pe')).toBe(32)
    expect(await boot(cap)).toEqual([GROW_PV, GROW_FS])
  })
})

test('checks the plain root minimum after partition growth on every boot', async () => {
  await growSandbox([], 256, 0, 768, async (boot) => {
    expect(await boot('MIN_ROOT_SIZE=16G')).toEqual([
      'sgdisk -e /dev/sda',
      'growpart --fudge 0 /dev/sda 4',
      GROW_FS
    ])
    expect(await boot('MIN_ROOT_SIZE=16G')).toEqual([GROW_FS])
    expect(await boot('MIN_ROOT_SIZE=16385M', false)).toEqual([])
  })
})

test('fails on an unchanged root or failed Btrfs resize and completes the next boot', async () => {
  await growSandbox([1600, 1600], 5760, 496, 0, async (boot) => {
    expect(await boot('lvextend() { return 0; }', false)).toEqual([GROW_PV])
    expect(await boot('btrfs() { return 1; }', false)).toEqual([
      GROW_PV,
      GROW_ROOT
    ])
    expect(await boot()).toEqual([GROW_PV, GROW_FS])
  })
})

test('writes queue-limit attrs before read_ahead_kb for KVM disks and raw AnyDB LV', async () => {
  const io = await read('./nix/mod/io.nix'),
    tune = await read('./nix/mod/tune.sh'),
    build = await read('./nix/lib/disk/image.js')
  const kvmRule = io
    .split('\n')
    .find((line) => line.includes('ATTR{removable}=="0"'))
  expect(kvmRule).toBeTruthy()
  const kvmRaIdx = kvmRule.indexOf('ATTR{queue/read_ahead_kb}="128"')
  expect(kvmRaIdx).toBeGreaterThan(-1)
  for (const attr of [
    'ATTR{queue/rotational}="0"',
    'ATTR{queue/add_random}="0"',
    'ATTR{queue/rq_affinity}="2"'
  ]) {
    const idx = kvmRule.indexOf(attr)
    expect(idx).toBeGreaterThan(-1)
    expect(idx).toBeLessThan(kvmRaIdx)
  }
  const ioRule = io.split('\n').find((line) => line.includes('anydb_raw'))
  expect(ioRule).toBeTruthy()
  expect(ioRule.indexOf('ATTR{queue/add_random}="0"')).toBeGreaterThan(-1)
  expect(ioRule.indexOf('ATTR{queue/read_ahead_kb}="0"')).toBeGreaterThan(
    ioRule.indexOf('ATTR{queue/add_random}="0"')
  )
  const rawFn = tune.slice(tune.indexOf('raw_lv_tune()'))
  expect(rawFn.indexOf('"$q/add_random"')).toBeGreaterThan(-1)
  expect(rawFn.indexOf('"$q/read_ahead_kb"')).toBeGreaterThan(
    rawFn.indexOf('"$q/add_random"')
  )
  expect(build).toContain('vg_pe - raw_lv_cnt')
  expect(build).toContain('-l 1 -r 0 -n ${lv_name}')
  expect(build).toContain("'anydb_raw' + (raw_lv_cnt === 1 ? '' : idx)")
})

test('disk-compact defragments before duperemove and skips NoCOW dirs', async () => {
  const script = await read('./nix/mod/disk-compact.sh'),
    defragIdx = script.indexOf('btrfs filesystem defragment -r -czstd'),
    dedupIdx = script.indexOf('duperemove -rdh')
  expect(defragIdx).toBeGreaterThan(-1)
  expect(dedupIdx).toBeGreaterThan(defragIdx)
  for (const nocow of ['/tmp', '/var/tmp', '/var/log/journal', '/mnt/db']) {
    expect(script).not.toContain(' ' + nocow)
  }
  expect(script).toContain('--delete-generations +2')
  expect(script).toContain('nix-store --optimise')
  expect(script).toContain('compress=zstd:6')
})
