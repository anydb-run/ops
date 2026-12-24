import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import read from '@1-/read'
import write from '@3-/write'

const shellRun = (cmd, cwd) => {
    const { exitCode, stderr } = Bun.spawnSync(['bash', '-c', cmd], { cwd })
    expect(exitCode, stderr.toString()).toBe(0)
  },
  sandbox = async (run) => {
    const dir = await mkdtemp(join(tmpdir(), 'nix-tune-'))
    try {
      await run(dir)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

test('sizes socket ceilings and builds without changing TCP defaults', async () => {
  const script = (await read('./nix/mod/tune.sh'))
    .replaceAll('/proc/', './proc/')
    .replaceAll('/run/', './run/')
  for (const [ram, cpu, ceiling, jobs, cores] of [
    [1024, 0, 8, 1, 1],
    [4096, 8, 16, 1, 4],
    [8192, 6, 32, 1, 6],
    [24576, 8, 64, 1, 8],
    [32768, 96, 64, 2, 16]
  ]) {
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
      expect((await read(path('net/netfilter/nf_conntrack_max'))).trim()).toBe(
        '65536'
      )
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
})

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

    expect(() => run('not-an-ip')).toThrow()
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

test('grows LVM raw LV up to RAW_LV_SIZE without undoing manual root shrink', async () => {
  const script = (await read('./nix/boot/grow.sh')).replaceAll(
    '/sys/class/block/',
    './sys/block/'
  )
  await sandbox(async (dir) => {
    write(join(dir, 'sys/block/sda4/partition'), '4\n')
    write(join(dir, 'sys/block/sda4/start'), '2623488\n')
    write(join(dir, 'sys/block/sda4/size'), '500000000\n')
    write(join(dir, 'sys/block/sda/size'), '502623488\n')
    const runGrow = (cur_raw, cur_root, vg_free) => {
      write(join(dir, 'calls'), '')
      shellRun(
        `RAW_LV_SIZE=50G
         pvs() { echo '  /dev/sda4'; }
         readlink() { echo '/dev/sda4'; }
         lsblk() {
           if [[ $2 == -dnro && $3 == PKNAME ]]; then echo 'sda'
           else echo 'disk gpt'; fi
         }
         lvs() {
           if [[ $* == *anydb_raw* ]]; then echo '${cur_raw}'
           else echo '${cur_root}'; fi
         }
         vgs() { echo '${vg_free}'; }
         lvextend() { echo "lvextend $*" >> calls; }
         btrfs() { echo "btrfs $*" >> calls; }
         pvresize() { echo "pvresize $*" >> calls; }
         sgdisk() { echo "sgdisk $*" >> calls; }
         growpart() { echo "growpart $*" >> calls; }
         ${script}`,
        dir
      )
    }
    // Initial small image: grow raw to 50G and root to 100%FREE.
    runGrow('16777216', '2147483648', '107374182400')
    let calls = await read(join(dir, 'calls'))
    expect(calls).toContain('lvextend -L 50G /dev/vg0/anydb_raw')
    expect(calls).toContain('lvextend -l +100%FREE /dev/vg0/root')

    // After manual root shrink (root still >= 16 GiB) and no disk resize: do NOT rebound root!
    runGrow('53687091200', '107374182400', '53687091200')
    calls = await read(join(dir, 'calls'))
    expect(calls).not.toContain('lvextend')
    expect(calls).toContain('btrfs filesystem resize max /')

    // Dual Option A raw LVs with explicit ROOT_LV_SIZE=90G preserves free PE!
    write(join(dir, 'calls'), '')
    shellRun(
      `RAW_LV_SIZE=75G
       ROOT_LV_SIZE=90G
       RAW_LV_CNT=2
       pvs() { echo '  /dev/sda4'; }
       readlink() { echo '/dev/sda4'; }
       lsblk() {
         if [[ $2 == -dnro && $3 == PKNAME ]]; then echo 'sda'
         else echo 'disk gpt'; fi
       }
       lvs() {
         case "$*" in
           *anydb_raw0*) echo '80530636800' ;;
           *anydb_raw1*) echo '80530636800' ;;
           *vg0/root*) echo '96636764160' ;;
           *) return 1 ;;
         esac
       }
       vgs() { echo '9395240960'; }
       lvextend() { echo "lvextend $*" >> calls; }
       btrfs() { echo "btrfs $*" >> calls; }
       pvresize() { echo "pvresize $*" >> calls; }
       sgdisk() { echo "sgdisk $*" >> calls; }
       growpart() { echo "growpart $*" >> calls; }
       ${script}`,
      dir
    )
    calls = await read(join(dir, 'calls'))
    expect(calls).not.toContain('lvextend')
  })
})

test('writes queue-limit attrs before read_ahead_kb for KVM disks and raw AnyDB LV', async () => {
  const io = await read('./nix/mod/io.nix'),
    tune = await read('./nix/mod/tune.sh'),
    build = await read('./nix/lib/build.js')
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
  expect(build).toContain('-l 100%FREE -r 0 -n anydb_raw')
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
