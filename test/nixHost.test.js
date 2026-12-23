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
import { anydbCompactNtBuild, anydbPeersEnvBuild } from '../nix/lib/anydb.js'
import nixGen, {
  GEN_HOSTS,
  VPS_CONNTRACK_BUCKETS,
  VPS_GUEST_KERNEL,
  VPS_IPV6_NEIGHBOR_HINT,
  VPS_IPV6_RECOVERY,
  VPS_NTS_PREFER_IPV4,
  VPS_NTS_EXTENDED_SLEW,
  VPS_RAW_LV_SIZE,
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

  test('renders AnyDB runtime public-IP peer env and compact.nt without EasyTier', () => {
    const net_cfg = { rpc_port: 9000, compact_port: 9310, use_public_ip: true },
      srv_li = CONF_HOST_LI.slice(0, 3),
      n1 = CONF_HOST_LI[3],
      peers_env = anydbPeersEnvBuild(CONF_HOST_LI, net_cfg),
      compact_nt = anydbCompactNtBuild(n1, srv_li, net_cfg)

    expect(peers_env).toContain('PEERS_V4="')
    expect(peers_env).toContain(n1[HOST_IPV4])
    expect(peers_env).toContain('PORTS="9000 9310"')
    expect(compact_nt).toContain('node_id: n1')
    expect(compact_nt).toContain('listen_addr: ' + n1[HOST_IPV4] + ':9310')
    expect(compact_nt).toContain(
      'obj_endpoint: http://' + srv_li[0][HOST_IPV4] + ':9000'
    )
    expect(compact_nt).not.toContain('10.88.')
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
      'opt/rust/config.toml',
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
      'disk-compact.service'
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
        ['n1', ['anydb/compact', 'claude']]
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
    expect(conf_map.get('c-us-01')[VPS_RAW_LV_SIZE]).toBe('50G')
    expect(conf_map.get('c-us-02')[VPS_RAW_LV_SIZE]).toBe('50G')
    expect(conf_map.get('c-us-03')[VPS_RAW_LV_SIZE]).toBe('50G')
    expect(conf_map.get('n1')[VPS_RAW_LV_SIZE]).toBe('')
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

    const rust_srv_nix = await read(join(DIR_NIX, 'soft/anydb/service.nix')),
      anydb_base_nix = await read(join(DIR_NIX, 'soft/anydb/default.nix')),
      compact_nix = await read(join(DIR_NIX, 'soft/anydb/compact.nix')),
      srv_nix = await read(join(DIR_NIX, 'soft/anydb/srv.nix')),
      dns_nix = await read(join(DIR_NIX, 'soft/anydb/dns.nix')),
      mail_nix = await read(join(DIR_NIX, 'soft/anydb/mail.nix')),
      flake_nix = await read(join(DIR_NIX, 'flake.nix'))
    expect(rust_srv_nix).toContain('Type = "notify";')
    expect(rust_srv_nix).toContain('ExecReload =')
    expect(rust_srv_nix).toContain('LimitMEMLOCK = "infinity";')
    expect(anydb_base_nix).toContain('anydb-peers-fw')
    expect(compact_nix).toContain('./service.nix')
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
        expect(item.raw_lv_size).toBe('50G')
      } else {
        expect(item.raw_lv_size).toBeUndefined()
      }
    }

    const def_conf = vpsConfResolve()
    expect(def_conf[VPS_IPV6_NEIGHBOR_HINT]).toBeUndefined()
    expect(def_conf[VPS_GUEST_KERNEL]).toBe(false)
    expect(def_conf[VPS_CONNTRACK_BUCKETS]).toBe(0)
    expect(def_conf[VPS_NTS_EXTENDED_SLEW]).toBe(false)
    expect(def_conf[VPS_NTS_PREFER_IPV4]).toBe(false)
    expect(def_conf[VPS_RAW_LV_SIZE]).toBe('')
    expect(vpsConfResolve({ raw_lv_size: '50G' })[VPS_RAW_LV_SIZE]).toBe('50G')
    expect(() => vpsConfResolve({ raw_lv_size: '50g' })).toThrow(
      'Invalid RAW_LV_SIZE'
    )
    expect(() => vpsConfResolve({ raw_lv_size: '0G' })).toThrow(
      'Invalid RAW_LV_SIZE'
    )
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
                full === join(DIR_NIX, 'kernel/variants.nix')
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
})
