import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import read from '@1-/read'
import write from '@3-/write'
import CONF_HOST_LI, {
  ANYDB_NET,
  HOST_TREE,
  VPS_ARM64_KVM,
  VPS_X64_KVM
} from 'conf/HOST.js'
import CONF_ET from 'conf/net/easytier.js'
import { LOCALE, TIMEZONE } from 'conf/os/SYS.js'
import hostFlat, {
  ARCH_ARM64,
  ARCH_X64,
  HOST_ARCH,
  HOST_IPV4,
  HOST_IPV4_GW,
  HOST_IPV4_PREFIX,
  HOST_IPV6,
  HOST_IPV6_GW,
  HOST_IPV6_PREFIX,
  HOST_NAME,
  HOST_PORT,
  HOST_VIRT,
  VIRT_KVM
} from 'lib/host/flat.js'
import { ET_V4, ET_V6, etNodeLi } from 'lib/net/easytier.js'
import { SOFT_BASE_LI, softNameLi } from 'lib/nix/SOFT.js'
import { confTargetLi } from '../cf/ops/src/monitor/HOST.js'
import {
  ANYDB_DEFAULT_SEED_MAX,
  ANYDB_DEFAULT_WITNESS_CNT,
  ANYDB_IP_MODE_DUAL,
  ANYDB_IP_MODE_V4,
  ANYDB_IP_MODE_V6,
  ANYDB_MAX_NODE_ENDPOINTS,
  ANYDB_PROD_EC_K,
  ANYDB_PROD_EC_M,
  ANYDB_PROD_SET_WIDTH,
  anydbCompactNtBuild,
  anydbEcProfileResolve,
  anydbEndpointLiBuild,
  anydbErasureSetHosts,
  anydbIpModeResolve,
  anydbNodeNtBuild,
  anydbPeersEnvBuild,
  anydbSrvNtBuild,
  anydbWitnessHostLi,
  formatHostPort
} from '../nix/lib/anydb.js'
import { elfArchCheck, elfArchRead, sshHostIp } from '../nix/lib/anydbOps.js'
import { DISK_RAW_SIZE } from 'lib/nix/DISK.js'
import {
  LAYOUT_RAW_SIZE,
  LAYOUT_RAW_CNT,
  LAYOUT_ROOT_SIZE
} from '../nix/lib/disk/plan.js'
import nixGen, {
  GEN_HOSTS,
  VPS_CONNTRACK_BUCKETS,
  VPS_GUEST_KERNEL,
  VPS_IPV6_NEIGHBOR_HINT,
  VPS_IPV6_RECOVERY,
  VPS_NTS_PREFER_IPV4,
  VPS_NTS_EXTENDED_SLEW,
  VPS_DISK_LAYOUT,
  VPS_UPLINK,
  VPS_DNS_V4,
  VPS_DNS_V6,
  VPS_LOCALE,
  VPS_NTP_NTS,
  VPS_SOFT,
  VPS_TIMEZONE,
  vpsConfMapLoad,
  vpsConfResolve
} from '../nix/lib/gen.js'
import { sha256Hex, sha256Sri } from '../nix/lib/hash.js'
import {
  hostByKey,
  hostGenObjLi,
  hostLiResolve,
  hostMeshIp
} from '../nix/lib/host.js'
import { DIR_DISK, DIR_NIX, VER_PATH } from '../nix/lib/path.js'

const OPS_ROOT = join(DIR_NIX, '..'),
  SKIP_DIR_SET = new Set(['conf', '.gen', 'node_modules', '.git', '.codegraph'])

describe('host tree and nix config helpers', () => {
  test('flattens tree with OS-agnostic numeric hardware specs', () => {
    const flat_li = hostFlat(HOST_TREE)
    expect(flat_li.length).toBe(4)
    expect(flat_li[0]).toEqual(CONF_HOST_LI[0])
    expect(flat_li[0][HOST_ARCH]).toBe(ARCH_X64)
    expect(flat_li[0][HOST_VIRT]).toBe(VIRT_KVM)
    expect(VPS_X64_KVM).toEqual([ARCH_X64, VIRT_KVM])
    expect(VPS_ARM64_KVM).toEqual([ARCH_ARM64, VIRT_KVM])
    expect(flat_li[1][HOST_IPV4_GW]).toBe(flat_li[2][HOST_IPV4_GW])
    expect(flat_li[2][HOST_NAME]).toBe('c-us-03')
    expect(flat_li[3][HOST_NAME]).toBe('n1')
    expect(flat_li[3][HOST_ARCH]).toBe(ARCH_ARM64)
    expect(ANYDB_NET.use_public_ip).toBe(true)
  })

  test('remains compatible with cf/ops monitor confTargetLi', () => {
    const target_li = confTargetLi(CONF_HOST_LI),
      first = CONF_HOST_LI[0]
    expect(target_li.length).toBe(8)
    expect(target_li[0]).toEqual([
      first[HOST_NAME],
      4,
      first[HOST_IPV4],
      first[HOST_PORT]
    ])
    expect(target_li[1]).toEqual([
      first[HOST_NAME],
      6,
      first[HOST_IPV6],
      first[HOST_PORT]
    ])
  })

  test('resolves hosts by name or IP and translates hardware for Nix', () => {
    const c2 = CONF_HOST_LI[1],
      c3 = CONF_HOST_LI[2]
    expect(hostByKey('c-us-02')[HOST_IPV4]).toBe(c2[HOST_IPV4])
    expect(hostByKey('c2')[HOST_NAME]).toBe('c-us-02')
    expect(hostByKey(c3[HOST_IPV4])[HOST_NAME]).toBe('c-us-03')
    expect(hostLiResolve([]).length).toBe(4)
    expect(
      hostLiResolve(['c1', 'c2', 'c3', 'n1']).map((h) => h[HOST_NAME])
    ).toEqual(['c-us-01', 'c-us-02', 'c-us-03', 'n1'])
    expect(hostMeshIp('c-us-01')).toBe('10.88.1.1')
    expect(hostMeshIp('c-us-02')).toBe('10.88.1.2')
    expect(hostMeshIp('c-us-03')).toBe('10.88.1.3')
    expect(hostMeshIp('n1')).toBe('10.88.0.3')
    expect(hostMeshIp('missing')).toBe('')
    expect(() => hostLiResolve(['missing'])).toThrow('Unknown host: missing')
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    )
    expect(sha256Sri('abc')).toBe(
      'sha256-ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0='
    )

    const obj_li = hostGenObjLi()
    expect(obj_li[3].system).toBe('aarch64-linux')
    expect(obj_li[0]).toEqual({
      name: CONF_HOST_LI[0][HOST_NAME],
      ipv4: CONF_HOST_LI[0][HOST_IPV4],
      ipv4_prefix: CONF_HOST_LI[0][HOST_IPV4_PREFIX],
      ipv4_gw: CONF_HOST_LI[0][HOST_IPV4_GW],
      ipv6: CONF_HOST_LI[0][HOST_IPV6],
      ipv6_prefix: CONF_HOST_LI[0][HOST_IPV6_PREFIX],
      ipv6_gw: CONF_HOST_LI[0][HOST_IPV6_GW],
      system: 'x86_64-linux',
      virt: 'kvm',
      port: CONF_HOST_LI[0][HOST_PORT]
    })
  })

  test('renders AnyDB runtime peer env, multi-seed node/compact.nt, and Option A srv.nt', () => {
    const net_cfg = { rpc_port: 9000, compact_port: 9310, use_public_ip: true },
      srv_li = CONF_HOST_LI.slice(0, 3),
      n1 = CONF_HOST_LI[3],
      peers_env = anydbPeersEnvBuild(CONF_HOST_LI, net_cfg),
      node_nt = anydbNodeNtBuild(n1, srv_li, net_cfg),
      compact_nt = anydbCompactNtBuild(n1, srv_li, net_cfg),
      srv0 = new Map(anydbSrvNtBuild(srv_li[0], srv_li, net_cfg, 2)),
      srv0_nt = srv0.get('node.nt'),
      obj_nt = srv0.get('obj.nt')

    expect(peers_env).toContain('PEERS_V4="')
    expect(peers_env).toContain(n1[HOST_IPV4])
    expect(peers_env).toContain('PORTS="9000 9001 9002 9310"')
    expect(node_nt).toContain('node_id: n1')
    expect(node_nt).toContain('peer_listen: ' + n1[HOST_IPV4] + ':9310')
    expect(node_nt).toContain(
      'tls:\n  peer_ca_cert: /etc/anydb/tls/peer-ca.pem\n  peer_cert: /etc/anydb/tls/peer.pem\n  peer_key: /etc/anydb/tls/peer.key\n'
    )
    expect(srv0_nt).toContain(
      'tls:\n  peer_ca_cert: /etc/anydb/tls/peer-ca.pem\n  peer_cert: /etc/anydb/tls/peer.pem\n  peer_key: /etc/anydb/tls/peer.key\n'
    )
    expect(node_nt).toContain('obj_peer_li:\n')
    expect(node_nt).not.toContain('consensus:')
    expect(node_nt).not.toContain('seed_li:')
    for (const srv of srv_li) {
      expect(node_nt).toContain('  - ' + srv[HOST_IPV4] + ':9001')
      expect(srv0_nt).toContain('- ' + srv[HOST_IPV4] + ':9001')
    }
    expect(compact_nt).toContain('enabled: true')
    expect(compact_nt).toContain('max_job_cnt: 4')
    expect(compact_nt).toContain('bottommost_level: 6')
    expect(node_nt).not.toContain('10.88.')
    expect(srv0_nt).not.toContain('10.88.')
    expect(peers_env).not.toContain('10.88.')
    expect(srv0_nt).toContain('admin_uds: /run/anydb/admin.sock')
    expect(obj_nt).toContain('path: /dev/anydb/raw0')
    expect(obj_nt).toContain('path: /dev/anydb/raw1')
    expect(obj_nt).toContain('ec_k: 4')
    expect(obj_nt).toContain('ec_m: 2')
    expect(srv0_nt).toContain('worker_core_cnt: 6')
    expect(srv0_nt).toContain('pin_cpu_li: 1,2,3,4,5,6,7')
    expect(srv0_nt).toContain('1@' + srv_li[0][HOST_IPV4] + ':9002')
    expect(srv0.size).toBe(8)
    expect(srv0.get('valkey.nt')).toBe(
      'enabled: true\nplain_listen: 127.0.0.1:6379\n'
    )
  })

  test('scales EC profile, witness quorum, seed cap, and erasure sets for 1,000-node production', () => {
    const net_cfg = { rpc_port: 9000, compact_port: 9310, use_public_ip: true }
    expect(ANYDB_PROD_EC_K).toBe(12)
    expect(ANYDB_PROD_EC_M).toBe(4)
    expect(ANYDB_PROD_SET_WIDTH).toBe(16)
    expect(ANYDB_DEFAULT_WITNESS_CNT).toBe(5)
    expect(ANYDB_DEFAULT_SEED_MAX).toBe(8)

    const synth = (count) =>
      Array.from({ length: count }, (_, i) => [
        'node-' + String(i).padStart(4, '0'),
        '192.0.2.' + ((i % 250) + 1),
        24,
        '192.0.2.254',
        '2001:db8::' + (i + 1),
        64,
        'fe80::1',
        ARCH_X64,
        VIRT_KVM,
        22
      ])

    expect(anydbEcProfileResolve(synth(1), 1, net_cfg)).toEqual({
      ec_k: 1,
      ec_m: 0
    })
    expect(anydbEcProfileResolve(synth(2), 1, net_cfg)).toEqual({
      ec_k: 1,
      ec_m: 1
    })
    expect(anydbEcProfileResolve(synth(3), 1, net_cfg)).toEqual({
      ec_k: 2,
      ec_m: 1
    })
    expect(anydbEcProfileResolve(synth(3), 2, net_cfg)).toEqual({
      ec_k: 4,
      ec_m: 2
    })
    expect(anydbEcProfileResolve(synth(8), 1, net_cfg)).toEqual({
      ec_k: 6,
      ec_m: 2
    })
    expect(anydbEcProfileResolve(synth(16), 1, net_cfg)).toEqual({
      ec_k: 12,
      ec_m: 4
    })
    expect(anydbEcProfileResolve(synth(1000), 2, net_cfg)).toEqual({
      ec_k: 12,
      ec_m: 4
    })
    expect(
      anydbEcProfileResolve(synth(3), 2, { ...net_cfg, ec_k: 3, ec_m: 3 })
    ).toEqual({
      ec_k: 3,
      ec_m: 3
    })

    const fleet = synth(1000)
    expect(anydbWitnessHostLi(synth(3)).length).toBe(3)
    expect(anydbWitnessHostLi(synth(4)).length).toBe(3)
    expect(anydbWitnessHostLi(fleet).length).toBe(5)
    expect(anydbErasureSetHosts(fleet[0], fleet).length).toBe(16)
    expect(anydbErasureSetHosts(fleet[20], fleet).length).toBe(16)
    expect(anydbErasureSetHosts(fleet[20], fleet)[0][HOST_NAME]).toBe(
      'node-0016'
    )

    const srv = new Map(
        anydbSrvNtBuild(fleet[50], fleet, net_cfg, 1, {
          has_dedicated_compact: true,
          shard_count: 1024,
          vcpu_cnt: 32
        })
      ),
      non_witness_nt = srv.get('node.nt')
    expect(srv.get('obj.nt')).toContain('ec_k: 12')
    expect(srv.get('obj.nt')).toContain('ec_m: 4')
    expect(non_witness_nt).toContain('shard_count: 1024')
    expect(non_witness_nt).toContain('worker_core_cnt: 30')
    expect(non_witness_nt).toContain(
      'pin_cpu_li: ' + Array.from({ length: 31 }, (_, i) => i + 1).join(',')
    )
    expect(non_witness_nt).toContain('consensus_enabled: false')
    expect(srv.get('compact.nt')).toBe('enabled: false\n')
    expect(srv.size).toBe(8)
    expect(srv.get('valkey.nt')).toBe(
      'enabled: true\nplain_listen: 127.0.0.1:6379\n'
    )

    const kv_section = non_witness_nt
        .split('kv_peer_li:\n')[1]
        .split('obj_peer_li:\n')[0],
      obj_section = non_witness_nt
        .split('obj_peer_li:\n')[1]
        .split('consensus:\n')[0],
      cons_section = non_witness_nt.split('  consensus_peer_li:\n')[1]
    expect(kv_section.trim().split('\n').length).toBe(8)
    expect(obj_section.trim().split('\n').length).toBe(16)
    expect(cons_section.trim().split('\n').length).toBe(5)

    // Verify ELF architecture gate rejects wrong-arch binaries before upload.
    const mkElf = (machine) => {
      const buf = Buffer.alloc(20)
      buf[0] = 0x7f
      buf[1] = 0x45
      buf[2] = 0x4c
      buf[3] = 0x46
      buf[5] = 1
      buf.writeUInt16LE(machine, 18)
      return buf
    }
    expect(elfArchRead(mkElf(62))).toBe(ARCH_X64)
    expect(elfArchRead(mkElf(183))).toBe(ARCH_ARM64)
    expect(() => elfArchRead(Buffer.from('not-an-elf'))).toThrow()
    expect(() => elfArchCheck(ARCH_ARM64, CONF_HOST_LI[0])).toThrow(
      'ELF arch mismatch'
    )
    expect(() => elfArchCheck(ARCH_X64, CONF_HOST_LI[0])).not.toThrow()
  })

  test('three-layer nix/disk files and boot/disk.nix invariants hold', async () => {
    const ver = JSON.parse(await read(VER_PATH))
    expect(ver.kernel).toBe('linuxPackages_latest')
    expect(ver.stateVersion).toMatch(/^\d{2}\.\d{2}$/)
    expect(ver.timezone).toBeUndefined()
    expect(ver.locale).toBeUndefined()
    expect(ver.soft.easytier).toMatch(/^\d+\.\d+\.\d+$/)
    expect(ver.soft.jcode).toMatch(/^\d+\.\d+\.\d+$/)

    const et_pkg = await read(join(DIR_NIX, '../tool/easytier/lib/pkg.js')),
      et_setup = await read(join(DIR_NIX, '../tool/easytier/setup.js'))
    expect(et_pkg).toContain('nix/ver.json')
    expect(et_setup).not.toContain("ET_VER = '")

    for (const rel of [
      'etc/mise/config.toml',
      'opt/bin/tool-init',
      'opt/init/mise.sh',
      'opt/init/rust.sh',
      'opt/init/fish.sh',
      'opt/init/nvim.sh',
      'opt/init/agy.sh',
      'opt/rust/config.toml',
      'root/.config/fish/conf.d/agy.fish',
      'root/.gitconfig',
      'root/.tmux.conf',
      'root/.tmux_default'
    ]) {
      expect(existsSync(join(DIR_DISK, rel))).toBe(true)
    }
    expect(existsSync(join(DIR_DISK, 'opt/bin/toolchain-init'))).toBe(false)

    const disk_nix = await read(join(DIR_NIX, 'boot/disk.nix')),
      boot_nix = await read(join(DIR_NIX, 'boot/default.nix')),
      layout_nix = await read(join(DIR_NIX, 'boot/layout.nix')),
      kernel_nix = await read(join(DIR_NIX, 'kernel/default.nix')),
      mod_default_nix = await read(join(DIR_NIX, 'mod/default.nix')),
      vm_nix = await read(join(DIR_NIX, 'mod/vm.nix')),
      io_nix = await read(join(DIR_NIX, 'mod/io.nix')),
      net_tune_nix = await read(join(DIR_NIX, 'mod/net-tune.nix')),
      sys_nix = await read(join(DIR_NIX, 'mod/sys.nix')),
      gc_nix = await read(join(DIR_NIX, 'mod/gc.nix')),
      storage_nix = await read(join(DIR_NIX, 'mod/storage.nix')),
      rust_nix = await read(join(DIR_NIX, 'soft/rust.nix')),
      rust_cfg = await read(join(DIR_DISK, 'opt/rust/config.toml')),
      rust_init = await read(join(DIR_DISK, 'opt/init/rust.sh')),
      agy_init = await read(join(DIR_DISK, 'opt/init/agy.sh')),
      agy_fish = await read(
        join(DIR_DISK, 'root/.config/fish/conf.d/agy.fish')
      ),
      deploy_js = await read(join(DIR_NIX, 'lib/deploy.js'))
    expect(disk_nix).toContain('disko.enableConfig = false;')
    expect(disk_nix).toContain('devices = lib.mkForce ["nodev"];')
    expect(disk_nix).toContain('boot.initrd = lib.mkIf rawLv')
    expect(disk_nix).toContain('services.lvm.enable = lib.mkIf rawLv true;')
    expect(disk_nix).toContain('configurationLimit = 2;')
    expect(disk_nix).toContain('devices/issue_discards = 1')
    expect(disk_nix).not.toContain('} // lib.optionalAttrs rawLv')
    expect(disk_nix).not.toContain('options = lib.mkForce')
    expect(disk_nix).toContain('inherit (vol) neededForBoot;')
    expect(disk_nix).not.toContain('"commit=60"')
    expect(disk_nix).not.toContain('chattr +C /mnt/db /tmp /var/lib')
    expect(layout_nix).toContain('"ssd"')
    expect(layout_nix).toContain('"compress=zstd:6"')
    expect(gc_nix).toContain('--delete-generations +2')
    expect(storage_nix).toContain('disk-compact')
    expect(storage_nix).toContain('duperemove')
    expect(storage_nix).toContain('compsize')
    expect(await read(join(DIR_NIX, 'setup/run.js'))).toContain(
      'sshBash(final_ip, COMPACT_SH, port, false, cli.jump)'
    )
    expect(await read(join(DIR_NIX, 'setup/lib/compact.js'))).toContain(
      'systemctl start disk-compact.service'
    )
    for (const flag of [
      'IO_URING',
      'BLK_DEV_DM',
      'DM_MIRROR',
      'BPF_JIT',
      'BPF_JIT_ALWAYS_ON',
      'XDP_SOCKETS',
      'CRC32_ARCH'
    ]) {
      expect(kernel_nix).toContain(flag)
    }
    expect(mod_default_nix).toContain('./vm.nix')
    expect(mod_default_nix).toContain('./io.nix')
    expect(vm_nix).toContain('"kernel.io_uring_disabled" = 0;')
    expect(vm_nix).toContain('if rawLv then 10 else 60')
    expect(io_nix).toContain('SYMLINK+="anydb/raw"')
    expect(io_nix).toContain('ATTR{queue/scheduler}="none"')
    expect(io_nix).toContain('ATTR{queue/rotational}="0"')
    expect(io_nix).toContain('ATTR{queue/rq_affinity}="2"')
    expect(net_tune_nix).toContain('"net.ipv4.tcp_ecn" = 2;')
    expect(net_tune_nix).toContain('"net.core.netdev_max_backlog" = 16384;')
    expect(net_tune_nix).not.toContain('tcp_migrate_req')
    expect(net_tune_nix).not.toContain('tcp_notsent_lowat')
    expect(sys_nix).toContain('"fs.nr_open" = nofile;')
    expect(sys_nix).not.toContain('tsc=reliable')
    expect(sys_nix).not.toContain('mitigations=off')
    expect(await read(join(DIR_NIX, 'mod/default.nix'))).toContain(
      './storage.nix'
    )
    expect(storage_nix).toContain('-dusage=0,limit=20 -musage=0,limit=20')
    expect(storage_nix).toContain('limit = "32M"')
    expect(storage_nix).toContain('fileSystems = ["/"]')
    expect(storage_nix).toContain('Sun *-*-01..07 03:30:00')
    expect(storage_nix).toContain('AccuracySec = lib.mkForce "1min"')
    expect(boot_nix).toContain('useTmpfs = false;')
    expect(rust_cfg).toContain('target-dir = "/tmp/rust/target"')
    expect(rust_nix).toContain('rustTargetDir = "/tmp/rust/target";')
    expect(rust_nix).toContain('kacheCacheDir = "/tmp/rust/kache";')
    expect(rust_nix).toContain('CARGO_TARGET_DIR = rustTargetDir;')
    expect(rust_nix).toContain('KACHE_CACHE_DIR = kacheCacheDir;')
    expect(rust_nix).toContain('local_store = "${kacheCacheDir}"')
    expect(rust_nix).toContain('x /tmp/rust')
    expect(rust_nix).toContain('rust-cache-gc')
    expect(rust_nix).toContain('${cargoHome}/downloads')
    expect(rust_nix).not.toContain('rm -rf')
    expect(rust_nix).not.toContain('--max-age 7d --stale-schema')
    expect(agy_init).toContain('/manifests/${platform}.json')
    expect(agy_init).toContain('/root/.local/bin')
    expect(agy_init).toContain('sha512sum -c -')
    expect(agy_fish).toContain('fish_add_path --global --path /root/.local/bin')
    expect(agy_fish).toContain('agy --dangerously-skip-permissions')
    expect(gc_nix).not.toContain('/tmp/rust')
    expect(rust_init).not.toContain('rm -rf')
    expect(deploy_js).toContain('nix-collect-garbage')
  })

  test('loads grouped soft modules from conf/vps and forbids hostnames or real IPs outside conf/', async () => {
    const base_name_li = softNameLi(SOFT_BASE_LI),
      expected_extra = new Map([
        ['c-us-01', ['anydb/srv']],
        ['c-us-02', ['anydb/srv']],
        ['c-us-03', ['anydb/srv']],
        ['n1', ['anydb/compact', 'claude', 'flat', 'purge']]
      ])
    const conf_map = await vpsConfMapLoad()
    for (const host of CONF_HOST_LI) {
      const name = host[HOST_NAME],
        conf = conf_map.get(name)
      expect(conf, 'missing VPS config for ' + name).toBeDefined()
      const soft_li = conf[VPS_SOFT],
        extra_li = expected_extra.get(name) || []
      expect(soft_li).toEqual([...base_name_li, ...extra_li])
      for (const soft of soft_li) {
        const has_file = existsSync(join(DIR_NIX, 'soft', soft + '.nix')),
          has_dir = existsSync(join(DIR_NIX, 'soft', soft, 'default.nix'))
        expect(has_file || has_dir).toBe(true)
      }
    }
    expect(conf_map.get('c-us-01')[VPS_IPV6_RECOVERY]).toBe(false)
    expect(conf_map.get('c-us-02')[VPS_IPV6_RECOVERY]).toBe(false)
    expect(conf_map.get('c-us-03')[VPS_IPV6_RECOVERY]).toBe(true)
    expect(conf_map.get('c-us-03')[VPS_IPV6_NEIGHBOR_HINT]).toBeArray()
    for (const name of ['c-us-01', 'c-us-02', 'c-us-03']) {
      expect(conf_map.get(name)[VPS_DISK_LAYOUT]).toEqual([
        '25G',
        2,
        '',
        '1M',
        '128M',
        '512M',
        '16G'
      ])
      expect(conf_map.get(name)[VPS_DISK_LAYOUT][LAYOUT_RAW_SIZE]).toBe('25G')
      expect(conf_map.get(name)[VPS_DISK_LAYOUT][LAYOUT_ROOT_SIZE]).toBe('')
      expect(conf_map.get(name)[VPS_DISK_LAYOUT][LAYOUT_RAW_CNT]).toBe(2)
    }
    expect(conf_map.get('n1')[VPS_DISK_LAYOUT][LAYOUT_RAW_SIZE]).toBe('')
    expect(conf_map.get('n1')[VPS_DISK_LAYOUT][LAYOUT_RAW_CNT]).toBe(0)
    expect(conf_map.get('n1')[VPS_NTS_EXTENDED_SLEW]).toBe(true)

    const tmp_dir = await mkdtemp(join(tmpdir(), 'ops-vps-group-'))
    try {
      write(
        join(tmp_dir, 'a.js'),
        `export default [1, 2].map((id) => ({ name: 'h' + id, conntrack_buckets: id === 2 ? 2048 : 1024 }))\n`
      )
      const loaded = await vpsConfMapLoad(tmp_dir)
      expect(loaded.get('h1')[VPS_CONNTRACK_BUCKETS]).toBe(1024)
      expect(loaded.get('h2')[VPS_CONNTRACK_BUCKETS]).toBe(2048)
      write(join(tmp_dir, 'b.js'), `export default [{ name: 'h2' }]\n`)
      await expect(vpsConfMapLoad(tmp_dir)).rejects.toThrow(
        'Duplicate VPS config for host: h2'
      )
      await rm(join(tmp_dir, 'b.js'))
      write(join(tmp_dir, 'c.js'), `export default {}\n`)
      await expect(vpsConfMapLoad(tmp_dir)).rejects.toThrow(
        'Invalid VPS config array in c.js'
      )
    } finally {
      await rm(tmp_dir, { recursive: true, force: true })
    }

    const soft_default_nix = await read(join(DIR_NIX, 'soft/default.nix')),
      profile_nix = await read(join(DIR_NIX, 'soft/profile.nix')),
      rust_srv_nix = await read(join(DIR_NIX, 'soft/anydb/service.nix')),
      anydb_base_nix = await read(join(DIR_NIX, 'soft/anydb/default.nix')),
      compact_nix = await read(join(DIR_NIX, 'soft/anydb/compact.nix')),
      srv_nix = await read(join(DIR_NIX, 'soft/anydb/srv.nix')),
      dns_nix = await read(join(DIR_NIX, 'soft/anydb/dns.nix')),
      mail_nix = await read(join(DIR_NIX, 'soft/anydb/mail.nix')),
      flake_nix = await read(join(DIR_NIX, 'flake.nix'))
    expect(soft_default_nix).toContain('./profile.nix')
    for (const pkg of [
      'perf',
      'bpftrace',
      'bcc',
      'inferno',
      'sysstat',
      'strace',
      'tcpdump',
      'wireshark-cli',
      'iperf3',
      'postgresql',
      'hyperfine',
      'valkey',
      'memtier-benchmark',
      'awscli2'
    ]) {
      expect(profile_nix).toContain(pkg)
    }
    expect(profile_nix).not.toContain('rustfilt')
    expect(rust_srv_nix).toContain('Type = "notify";')
    expect(rust_srv_nix).toContain('ExecReload =')
    expect(rust_srv_nix).toContain('LimitMEMLOCK = "infinity";')
    expect(anydb_base_nix).toContain('anydb-peers-fw')
    expect(anydb_base_nix).toContain('pkgs.nftables')
    expect(anydb_base_nix).toContain('0x616e6462')
    expect(compact_nix).toContain('./service.nix')
    expect(compact_nix).toContain('--conf-dir /etc/anydb')
    expect(compact_nix).not.toContain('easytier')
    expect(srv_nix).toContain('./service.nix')
    expect(srv_nix).not.toContain('easytier')
    expect(dns_nix).toContain('./service.nix')
    expect(mail_nix).toContain('./service.nix')
    expect(flake_nix).toContain('rawLv = (host.raw_lv_size or "") != "";')

    const gen_li = await nixGen(),
      hosts_json = JSON.parse(await read(gen_li[GEN_HOSTS]))
    for (const item of hosts_json) {
      const extra_li = expected_extra.get(item.name) || []
      expect(item.soft).toEqual([...base_name_li, ...extra_li])
      expect(item.locale).toBe(LOCALE)
      expect(item.timezone).toBe(TIMEZONE)
      expect(Array.isArray(item.dns_v4)).toBe(true)
      expect(Array.isArray(item.dns_v6)).toBe(true)
      expect(item.ntp_nts).toBeArray()
      if (item.name.startsWith('c-us-')) {
        expect(item.boot_sizes).toEqual({
          bios: '1M',
          esp: '128M',
          boot: '512M'
        })
        expect(item.raw_lv_size).toBe('25G')
        expect(item.root_lv_size).toBeUndefined()
        expect(item.raw_lv_cnt).toBe(2)
      } else {
        expect(item.boot_sizes).toEqual({ bios: '1M', esp: '256M', boot: '1G' })
        expect(item.raw_lv_size).toBeUndefined()
        expect(item.raw_lv_cnt).toBeUndefined()
      }
    }

    const def_conf = vpsConfResolve()
    expect(def_conf[VPS_IPV6_NEIGHBOR_HINT]).toBeUndefined()
    expect(def_conf[VPS_GUEST_KERNEL]).toBe(false)
    expect(def_conf[VPS_CONNTRACK_BUCKETS]).toBe(0)
    expect(def_conf[VPS_NTS_EXTENDED_SLEW]).toBe(false)
    expect(def_conf[VPS_NTS_PREFER_IPV4]).toBe(false)
    expect(def_conf[VPS_DISK_LAYOUT][LAYOUT_RAW_SIZE]).toBe('')
    const layout = (size) =>
      vpsConfResolve({ disk: [[DISK_RAW_SIZE, size]] })[VPS_DISK_LAYOUT]
    expect(layout('50G')[LAYOUT_RAW_SIZE]).toBe('50G')
    for (const key of [
      'raw_lv_size',
      'raw_lv_cnt',
      'root_lv_size',
      'compact_boot'
    ]) {
      expect(() => vpsConfResolve({ [key]: 1 })).toThrow(key)
      expect(() => vpsConfResolve({ [key]: 1, disk: [] })).toThrow(key)
    }
    expect(() => layout('50g')).toThrow('Invalid disk size')
    expect(() => layout('0G')).toThrow('Invalid disk size')
    expect(def_conf[VPS_SOFT]).toEqual(base_name_li)
    expect(def_conf[VPS_LOCALE]).toBe(LOCALE)
    expect(def_conf[VPS_TIMEZONE]).toBe(TIMEZONE)
    expect(def_conf[VPS_DNS_V4]).toEqual([])
    expect(def_conf[VPS_DNS_V6]).toEqual([])
    expect(def_conf[VPS_NTP_NTS]).toEqual([])

    const ov_conf = vpsConfResolve({
      soft: SOFT_BASE_LI.slice(0, 2),
      locale: 'en_US.UTF-8',
      timezone: 'UTC',
      dns_v4: ['1.1.1.1'],
      dns_v6: ['2606:4700:4700::1111'],
      ntp_nts: ['time.cloudflare.com'],
      guest_kernel: true,
      ipv6_neighbor_hint: ['02:00:00:00:00:01', '02:00:00:00:00:03'],
      uplink: 'ens3',
      conntrack_buckets: 131072,
      nts_extended_slew: true,
      nts_prefer_ipv4: true
    })
    expect(ov_conf[VPS_SOFT]).toEqual(base_name_li.slice(0, 2))
    expect(ov_conf[VPS_IPV6_RECOVERY]).toBe(false)
    expect(vpsConfResolve({ ipv6_recovery: true })[VPS_IPV6_RECOVERY]).toBe(
      true
    )
    expect(ov_conf[VPS_IPV6_NEIGHBOR_HINT]).toEqual([
      '02:00:00:00:00:01',
      '02:00:00:00:00:03'
    ])
    expect(ov_conf[VPS_GUEST_KERNEL]).toBe(true)
    expect(ov_conf[VPS_UPLINK]).toBe('ens3')
    expect(ov_conf[VPS_CONNTRACK_BUCKETS]).toBe(131072)
    expect(ov_conf[VPS_NTS_EXTENDED_SLEW]).toBe(true)
    expect(ov_conf[VPS_NTS_PREFER_IPV4]).toBe(true)
    expect(ov_conf[VPS_LOCALE]).toBe('en_US.UTF-8')
    expect(ov_conf[VPS_TIMEZONE]).toBe('UTC')
    expect(ov_conf[VPS_DNS_V4]).toEqual(['1.1.1.1'])
    expect(ov_conf[VPS_DNS_V6]).toEqual(['2606:4700:4700::1111'])
    expect(ov_conf[VPS_NTP_NTS]).toEqual(['time.cloudflare.com'])

    const secret_ip_set = new Set()
    for (const h of CONF_HOST_LI) {
      if (h[HOST_IPV4]) secret_ip_set.add(h[HOST_IPV4])
      if (h[HOST_IPV4_GW]) secret_ip_set.add(h[HOST_IPV4_GW])
      if (h[HOST_IPV6]) secret_ip_set.add(h[HOST_IPV6])
    }
    for (const n of etNodeLi(CONF_ET, CONF_HOST_LI)) {
      if (n[ET_V4]) secret_ip_set.add(n[ET_V4])
      if (n[ET_V6]) secret_ip_set.add(n[ET_V6])
    }
    const secret_ip_li = [...secret_ip_set],
      forbidden_li = [
        ...CONF_HOST_LI.map((h) => h[HOST_NAME]),
        'i18n.site',
        'i18n-org@',
        'anydb/ops',
        'anygit/lazyvim',
        'gh_mirrors/tid/tide',
        'jssite.js',
        'anydb-ops-ed25519'
      ],
      scanPublicIps = async (dir) => {
        for (const ent of await readdir(dir, { withFileTypes: true })) {
          if (SKIP_DIR_SET.has(ent.name)) continue
          const full = join(dir, ent.name)
          if (ent.isDirectory()) {
            await scanPublicIps(full)
          } else if (
            /\.(js|mjs|cjs|ts|nix|sh|md|json|toml|yml|yaml|sql)$/.test(
              ent.name
            ) ||
            ent.name === '.gitconfig' ||
            ent.name === 'tool-init'
          ) {
            const text = await read(full)
            for (const ip of secret_ip_li) {
              expect(text, full + ' leaked IP ' + ip).not.toContain(ip)
            }
            if (full.startsWith(DIR_NIX)) {
              // The public GCC CPU name ends with a private host's short name.
              const public_text =
                full === join(DIR_NIX, 'kernel/variant_li.nix')
                  ? text.replaceAll('"neoverse-n1"', '""')
                  : text
              for (const literal of forbidden_li) {
                expect(public_text).not.toContain(literal)
              }
            }
          }
        }
      }
    await scanPublicIps(OPS_ROOT)
  })

  test('formatHostPort formats IPv4 and brackets IPv6 endpoints cleanly', () => {
    expect(formatHostPort('198.51.100.1', 9001)).toBe('198.51.100.1:9001')
    expect(formatHostPort('2001:db8::1', 9001)).toBe('[2001:db8::1]:9001')
    expect(formatHostPort('[2001:db8::1]', 9001)).toBe('[2001:db8::1]:9001')
  })

  test('supports ip_mode ipv4/ipv6/dual, extra_ip_li multi-channel rendering, DaemonCfg compatibility, and EasyTier isolation', () => {
    const mkHost = (name, v4, v6) => [
        name,
        v4,
        24,
        '198.51.100.254',
        v6,
        64,
        'fe80::1',
        ARCH_X64,
        VIRT_KVM,
        22
      ],
      srv_li = [
        mkHost('srv-0', '198.51.100.11', '2001:db8::11'),
        mkHost('srv-1', '198.51.100.12', '2001:db8::12'),
        mkHost('srv-2', '198.51.100.13', '2001:db8::13')
      ],
      cmp = mkHost('cmp-0', '198.51.100.20', '2001:db8::20'),
      base_net = { rpc_port: 9000, compact_port: 9310, use_public_ip: true }

    expect(anydbIpModeResolve()).toBe(ANYDB_IP_MODE_V4)
    expect(anydbIpModeResolve({ ip_mode: ANYDB_IP_MODE_V6 })).toBe(
      ANYDB_IP_MODE_V6
    )
    expect(anydbIpModeResolve({ ip_mode: ANYDB_IP_MODE_DUAL })).toBe(
      ANYDB_IP_MODE_DUAL
    )
    expect(() => anydbIpModeResolve({ ip_mode: 'bad' })).toThrow(
      'Invalid ANYDB_NET.ip_mode'
    )

    // Pure IPv6 mode emits [ip]:port and id@[ip]:port compatible with current DaemonCfg.
    const v6_net = { ...base_net, ip_mode: ANYDB_IP_MODE_V6 },
      v6_files = new Map(anydbSrvNtBuild(srv_li[0], srv_li, v6_net, 2)),
      v6_srv = v6_files.get('node.nt'),
      v6_node = anydbNodeNtBuild(cmp, srv_li, v6_net)
    expect(v6_files.get('pg.nt')).toContain('plain_listen: [::]:5432')
    expect(v6_srv).toContain('peer_listen: [2001:db8::11]:9000')
    expect(v6_files.get('s3.nt')).toContain('listen: [::]:9010')
    expect(v6_srv).toContain('  - [2001:db8::12]:9000')
    expect(v6_srv).toContain('  - [2001:db8::13]:9001')
    expect(v6_srv).toContain('    - 1@[2001:db8::11]:9002')
    expect(v6_srv).toContain('    - 2@[2001:db8::12]:9002')
    expect(v6_srv).not.toContain('peer_listen_li:')
    expect(v6_srv).not.toContain('advertise_endpoint_li:')
    expect(v6_node).toContain('peer_listen: [2001:db8::20]:9310')
    expect(v6_node).toContain('obj_peer_li:\n  - [2001:db8::11]:9001')
    expect(v6_node).not.toContain('consensus:')
    expect(v6_node).not.toContain('endpoint_li:')

    // Dual mode with extra_ip_li keeps current DaemonCfg schema valid by default,
    // while filtering plane-scoped extra NICs into kv_peer_li / obj_peer_li / peers.env.
    const dual_net = {
        ...base_net,
        ip_mode: ANYDB_IP_MODE_DUAL,
        extra_ip_li: {
          'srv-0': [
            {
              ip: '203.0.113.11',
              net_class: 'public',
              planes: ['bulk'],
              nic_group: 1,
              weight: 200
            },
            {
              ip: '2001:db8:1::11',
              net_class: 'public',
              planes: ['data', 'bulk'],
              nic_group: 2,
              weight: 150
            }
          ]
        }
      },
      dual_peers = anydbPeersEnvBuild([...srv_li, cmp], dual_net),
      dual_srv = new Map(anydbSrvNtBuild(srv_li[0], srv_li, dual_net, 2)).get(
        'node.nt'
      ),
      dual_node = anydbNodeNtBuild(cmp, srv_li, dual_net)

    expect(dual_peers).toContain('203.0.113.11')
    expect(dual_peers).toContain('2001:db8:1::11')
    expect(dual_peers).not.toContain('10.88.')
    expect(dual_srv).toContain('peer_listen: 198.51.100.11:9000')
    expect(dual_srv).toContain('  - 198.51.100.11:9000')
    expect(dual_srv).toContain('  - [2001:db8::11]:9000')
    expect(dual_srv).toContain('  - [2001:db8:1::11]:9000')
    expect(dual_srv).not.toContain('203.0.113.11:9000')
    expect(dual_srv).toContain('  - 203.0.113.11:9001')
    expect(dual_srv).toContain('  - [2001:db8:1::11]:9001')
    expect(dual_srv).toContain('    - 1@198.51.100.11:9002')
    expect(dual_srv).not.toContain('peer_listen_li:')
    expect(dual_srv).not.toContain('advertise_endpoint_li:')
    expect(dual_node).toContain('obj_peer_li:\n')
    expect(dual_node).toContain('  - 203.0.113.11:9001')
    expect(dual_node).toContain('  - [2001:db8:1::11]:9001')
    expect(dual_node).not.toContain('consensus:')
    expect(dual_node).not.toContain('advertise_endpoint_li:')

    // Both server and dedicated compact nodes support multi-channel metadata (`P08` + `G12`).
    const mc_net = { ...dual_net, multi_channel: true },
      mc_srv = new Map(anydbSrvNtBuild(srv_li[0], srv_li, mc_net, 2)).get(
        'node.nt'
      ),
      mc_node = anydbNodeNtBuild(cmp, srv_li, mc_net),
      ep_li = anydbEndpointLiBuild(srv_li[0], mc_net, 9000)

    expect(ep_li).toEqual([
      {
        addr: '198.51.100.11:9000',
        net_class: 'public',
        planes: ['control', 'data', 'bulk'],
        nic_group: 0,
        weight: 100
      },
      {
        addr: '203.0.113.11:9000',
        net_class: 'public',
        planes: ['bulk'],
        nic_group: 1,
        weight: 200
      },
      {
        addr: '[2001:db8:1::11]:9000',
        net_class: 'public',
        planes: ['data', 'bulk'],
        nic_group: 2,
        weight: 150
      },
      {
        addr: '[2001:db8::11]:9000',
        net_class: 'public',
        planes: ['control', 'data', 'bulk'],
        nic_group: 0,
        weight: 100
      }
    ])
    expect(mc_srv).toContain('peer_listen_li:')
    expect(mc_srv).toContain('  - [2001:db8::11]:9000')
    expect(mc_srv).toContain('  - 203.0.113.11:9000')
    expect(mc_srv).toContain('  - [2001:db8:1::11]:9000')
    expect(mc_srv).toContain('advertise_endpoint_li:')
    expect(mc_srv).not.toContain('10.88.')
    expect(mc_node).toContain('peer_listen_li:')
    expect(mc_node).toContain('advertise_endpoint_li:')
    expect(ANYDB_MAX_NODE_ENDPOINTS).toBe(8)

    const bracket_v6_net = {
      ...base_net,
      ip_mode: ANYDB_IP_MODE_DUAL,
      extra_ip_li: {
        'cmp-0': ['[2001:db8:2::20]']
      }
    }
    expect(anydbPeersEnvBuild([cmp], bracket_v6_net)).toContain(
      '2001:db8:2::20'
    )
    expect(anydbPeersEnvBuild([cmp], bracket_v6_net)).not.toContain(
      '[2001:db8:2::20]'
    )
    expect(
      anydbEndpointLiBuild(cmp, bracket_v6_net, 9310).map((ep) => ep.addr)
    ).toContain('[2001:db8:2::20]:9310')

    // Reject EasyTier mesh IPs in cluster endpoints and extra_ip_li.
    const et_host = mkHost('srv-et', '10.88.1.99', '')
    expect(() => anydbPeersEnvBuild([et_host], base_net)).toThrow(
      'EasyTier mesh IP is forbidden'
    )
    expect(() => anydbSrvNtBuild(et_host, [et_host], base_net)).toThrow(
      'EasyTier mesh IP is forbidden'
    )
    expect(() =>
      anydbEndpointLiBuild(
        srv_li[0],
        {
          ...base_net,
          extra_ip_li: { 'srv-0': ['10.88.2.5'] }
        },
        9000
      )
    ).toThrow('EasyTier mesh IP is forbidden')

    // Verify --mesh SSH routing uses EasyTier only for SSH management with public fallback.
    expect(sshHostIp(CONF_HOST_LI[0], false)).toBe(CONF_HOST_LI[0][HOST_IPV4])
    expect(sshHostIp(CONF_HOST_LI[0], true)).toBe('10.88.1.1')
    expect(sshHostIp(cmp, true)).toBe('198.51.100.20')
    expect(sshHostIp(mkHost('v6-only', '', '2001:db8::50'), true)).toBe(
      '2001:db8::50'
    )

    const help_res = Bun.spawnSync(
      [process.execPath, 'nix/anydb.js', '--help'],
      { cwd: OPS_ROOT }
    )
    expect(help_res.exitCode).toBe(0)
    expect(help_res.stdout.toString()).toContain('--mesh')
  })

  test('anydbPeersEnvBuild handles array and per-host map opts.extra_ip_li', () => {
    const mkHost = (name, v4, v6) => [
        name,
        v4,
        24,
        '198.51.100.254',
        v6,
        64,
        'fe80::1',
        ARCH_X64,
        VIRT_KVM,
        22
      ],
      h0 = mkHost('h-0', '198.51.100.1', '2001:db8::1'),
      h1 = mkHost('h-1', '198.51.100.2', '2001:db8::2'),
      net_cfg = { rpc_port: 9000, compact_port: 9310, use_public_ip: true }

    const arr_env = anydbPeersEnvBuild([h0, h1], net_cfg, {
      extra_ip_li: [
        '198.51.100.1',
        '203.0.113.10',
        '203.0.113.10',
        '[2001:db8:1::10]',
        '2001:db8:1::10'
      ]
    })
    expect(arr_env).toBe(
      [
        'PEERS_V4="198.51.100.1 203.0.113.10 198.51.100.2"',
        'PEERS_V6="2001:db8::1 2001:db8:1::10 2001:db8::2"',
        'PORTS="9000 9001 9002 9310"'
      ].join('\n') + '\n'
    )
    expect(() =>
      anydbPeersEnvBuild([h0], net_cfg, { extra_ip_li: ['10.88.2.5'] })
    ).toThrow('EasyTier mesh IP is forbidden')

    const map_env = anydbPeersEnvBuild([h0, h1], net_cfg, {
      extra_ip_li: {
        'h-0': ['203.0.113.20', '[2001:db8:2::20]', '198.51.100.1'],
        'h-1': ['203.0.113.20', '2001:db8:2::20', '192.0.2.21'],
        other: ['192.0.2.99', '2001:db8:9::99']
      }
    })
    expect(map_env).toBe(
      [
        'PEERS_V4="198.51.100.1 203.0.113.20 198.51.100.2 192.0.2.21"',
        'PEERS_V6="2001:db8::1 2001:db8:2::20 2001:db8::2"',
        'PORTS="9000 9001 9002 9310"'
      ].join('\n') + '\n'
    )
    expect(() =>
      anydbPeersEnvBuild([h0], net_cfg, {
        extra_ip_li: { 'h-0': ['10.88.2.5'] }
      })
    ).toThrow('EasyTier mesh IP is forbidden')
  })
})
