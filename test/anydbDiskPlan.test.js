import { DISK_RAW_CNT, DISK_RAW_SIZE } from 'lib/nix/DISK.js'
import { expect, test } from 'bun:test'
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import write from '@3-/write'

const fixture = async (dir) => {
  const copy = async (file, to = file) => {
      const dest = join(dir, to)
      await mkdir(dirname(dest), { recursive: true })
      await copyFile(join(import.meta.dirname, '..', file), dest)
    },
    put = (file, text) => write(join(dir, file), text),
    fail = '()=>{ throw Error("unexpected I/O") }'
  for (const name of [
    'anydb',
    'anydbMail',
    'anydbMailFiles',
    'anydbPki',
    'anydbSrvConfig',
    'deploy',
    'gen',
    'disk/plan',
    'disk/rsync',
    'hash',
    'path',
    'sync'
  ])
    await copy('nix/lib/' + name + '.js')
  await copy('nix/soft/anydb/srv-config.sh')
  for (const file of [
    'lib/host/flat.js',
    'lib/nix/SOFT.js',
    'lib/nix/DISK.js',
    'lib/crypto/utf8.js',
    'lib/acme/b64.js',
    'lib/acme/derEncode.js'
  ])
    await copy(file, 'node_modules/' + file)
  for (const pkg of ['@1-/read', '@3-/write'])
    put('node_modules/' + pkg + '/index.js', 'export default ' + fail)
  put(
    'node_modules/conf/HOST.js',
    `
    export const ANYDB_NET = {rpc_port: 9000, compact_port: 9050, ec_k: 1, ec_m: 0}
    export default ['one','multi','zero','large','nosize','compact','other'].map(
      (name,i)=>[name, '192.0.2.'+(i+1),24,'','',0,'',1,1,22])
  `
  )
  put(
    'node_modules/conf/os/SYS.js',
    'export const DNS_V4_LI=[],DNS_V6_LI=[],LOCALE="",NTP_NTS_LI=[],TIMEZONE=""'
  )
  put(
    'node_modules/conf/os/REPO.js',
    'export const NVIM_BRANCH="",NVIM_GIT="",TIDE_MIRROR_GIT=""'
  )
  put('node_modules/conf/net/easytier.js', 'export default []')
  put(
    'node_modules/lib/net/easytier.js',
    'export const CFG_CIDR_PREFIX=2,ET_IP=1,etNodeLi=()=>[],etMeshCidr=()=>"",etNodeByName=()=>null,etTomlBuild=()=>""'
  )
  put('node_modules/lib/zx.js', 'export default ' + fail)
  put('nix/lib/host.js', 'export const hostMeshIp=()=>"",hostGenObjLi=' + fail)
  put('nix/lib/build.js', 'export const sysBuild=' + fail)
  put(
    'nix/lib/ssh.js',
    'export const sshBash=' +
      fail +
      ',keyEnsure=sshBash,scpPut=sshBash,sshHostBracket=sshBash,sshOptLi=sshBash'
  )
  put(
    'conf/vps/fixture.js',
    `
    import { SOFT_ANYDB_SRV, SOFT_ANYDB_COMPACT } from 'lib/nix/SOFT.js'
    import { DISK_RAW_CNT, DISK_RAW_SIZE } from 'lib/nix/DISK.js'
    const srv = (name, cnt, size = '5G') => ({
      name, disk: [[DISK_RAW_SIZE, size], [DISK_RAW_CNT, cnt]], soft: [SOFT_ANYDB_SRV]
    })
    export default [srv('one'),srv('multi',16),srv('zero',0),srv('large',17),
      srv('nosize',1,''),{name:'compact',soft:[SOFT_ANYDB_COMPACT]},{name:'other'}]
  `
  )
}

test('validates all selected role files before build, switch or sync, without live inventory', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'anydb-plan-')),
    prevPkiDir = process.env.ANYDB_PKI_DIR
  process.env.ANYDB_PKI_DIR = join(dir, 'pki')
  try {
    await fixture(dir)
    const load = (file) => import(join(dir, file)),
      { hostDeployLi, OPT_SYNC_ONLY } = await load('nix/lib/deploy.js'),
      { anydbPlan, diskSync } = await load('nix/lib/sync.js'),
      { default: hosts, ANYDB_NET } = await load('node_modules/conf/HOST.js'),
      { anydbSrvNtBuild } = await load('nix/lib/anydb.js')
    for (const count of [0, -1, 1.5, '2', null, 17])
      expect(() => anydbSrvNtBuild(hosts[0], hosts, ANYDB_NET, count)).toThrow(
        'RAW_LV_CNT'
      )
    const { default: configs } = await load('conf/vps/fixture.js'),
      invalid = configs.splice(2, 3)
    for (const bad of hosts.slice(2, 5)) {
      configs.push(invalid.find((entry) => entry.name === bad[0]))
      for (const opts of [[], [[OPT_SYNC_ONLY, true]]])
        await expect(hostDeployLi([hosts[0], bad], opts)).rejects.toThrow(
          'raw LV count'
        )
      await expect(diskSync(bad[1], 22, bad[0])).rejects.toThrow('raw LV count')
      configs.pop()
    }
    // A syntactically valid plain disk is not a storage server.
    const zero = invalid[0]
    configs.push({ ...zero, disk: [[DISK_RAW_CNT, 0]] })
    for (const names of [['zero'], ['one'], ['compact']]) {
      await expect(anydbPlan(names)).rejects.toThrow('Missing RAW_LV_SIZE')
    }
    expect((await anydbPlan(['other'])).size).toBe(0)
    configs.pop()
    // Per-host defaults must not silently create incompatible EC layouts.
    configs.push({
      ...zero,
      disk: [
        [DISK_RAW_CNT, 2],
        [DISK_RAW_SIZE, '5G']
      ]
    })
    const { ec_k, ec_m } = ANYDB_NET
    delete ANYDB_NET.ec_k
    delete ANYDB_NET.ec_m
    await expect(anydbPlan(['one'])).rejects.toThrow('Inconsistent EC')
    ANYDB_NET.ec_k = ec_k
    ANYDB_NET.ec_m = ec_m
    expect((await anydbPlan(['one'])).size).toBe(1)
    configs.pop()
    // A valid batch reaches the isolated build boundary.
    await expect(hostDeployLi([hosts[0]])).rejects.toThrow('unexpected I/O')
    expect((await anydbPlan(['other'])).size).toBe(0)
    const plan = await anydbPlan(['other', 'compact', 'multi', 'one'])
    expect(plan.has('other')).toBe(false)
    const [, node, compact, disabled, compactTls] = plan.get('compact')
    expect(node).toContain('node_id: compact')
    expect(node).toContain('peer_ca_cert: /etc/anydb/tls/peer-ca.pem')
    expect(compact).toContain('enabled: true')
    expect(disabled).toBeNull()
    expect(compactTls?.isCompact).toBe(true)
    expect(compactTls?.caCertPem).toContain('BEGIN CERTIFICATE')
    const files = (name) => {
        const [, , , entries] = plan.get(name)
        return new Map(entries)
      },
      single = files('one'),
      many = files('multi').get('obj.nt')
    expect(single.size).toBe(8)
    expect(single.get('obj.nt')).toContain('/dev/anydb/raw\n')
    expect(single.get('obj.nt')).not.toContain('raw0')
    expect(single.get('compact.nt')).toBe('enabled: false\n')
    expect(single.get('valkey.nt')).toBe(
      'enabled: true\nplain_listen: 127.0.0.1:6379\n'
    )
    expect(many.match(/path: /g)).toHaveLength(16)
    expect(many).toContain('/dev/anydb/raw15\n')
    expect(many).not.toContain('raw16')
  } finally {
    if (prevPkiDir === undefined) delete process.env.ANYDB_PKI_DIR
    else process.env.ANYDB_PKI_DIR = prevPkiDir
    await rm(dir, { recursive: true, force: true })
  }
})
