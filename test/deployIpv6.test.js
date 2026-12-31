import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const result = await Bun.build({
    entrypoints: [import.meta.dirname + '/../nix/lib/deploy.js'],
    target: 'bun',
    plugins: [
      {
        name: 'offline-deploy',
        setup(build) {
          build.onResolve(
            {
              filter:
                /^(lib\/host\/flat\.js|lib\/zx\.js|\.\/anydbSrvConfig\.js|\.\/build\.js|\.\/host\.js|\.\/ssh\.js|\.\/sync\.js)$/
            },
            ({ path }) => ({ path, namespace: 'stub' })
          )
          build.onLoad({ filter: /.*/, namespace: 'stub' }, ({ path }) => {
            if (path === 'lib/host/flat.js') {
              return {
                contents:
                  'export const HOST_NAME=0,HOST_IPV4=1,HOST_IPV6=4,HOST_PORT=9',
                loader: 'js'
              }
            }
            if (path === 'lib/zx.js') {
              return {
                contents:
                  'export default () => { throw new Error("unexpected shell call") }',
                loader: 'js'
              }
            }
            if (path === './anydbSrvConfig.js') {
              return {
                contents: 'export const srvSwitchCheck=""',
                loader: 'js'
              }
            }
            if (path === './build.js') {
              return {
                contents: 'export const sysBuild=async()=>[]',
                loader: 'js'
              }
            }
            if (path === './host.js') {
              return {
                contents: 'export const hostMeshIp=()=>""',
                loader: 'js'
              }
            }
            if (path === './ssh.js') {
              return {
                contents:
                  'export const keyEnsure=async()=>{},sshBash=async()=>{},sshHostBracket=(ip)=>ip.includes(":")&&!ip.startsWith("[")?"["+ip+"]":ip,sshOptLi=()=>[]',
                loader: 'js'
              }
            }
            return {
              contents:
                'export const SYNC_CHANGED_LI=0,SYNC_MISE_CHANGED=1,anydbPlan=async()=>new Map(),diskSync=async()=>[[],false]',
              loader: 'js'
            }
          })
        }
      }
    ]
  }),
  { hostDeployLi, OPT_PREBUILT } = await import(
    'data:text/javascript;base64,' +
      Buffer.from(await result.outputs[0].arrayBuffer()).toString('base64')
  ),
  host = (name, ipv4, ipv6, port = 22) => [
    name,
    ipv4,
    24,
    '',
    ipv6,
    64,
    '',
    0,
    0,
    port
  ]

test('hostDeployLi falls back to IPv6 when IPv4 is absent and prefers IPv4 when present', async () => {
  const seen = [],
    deps = {
      prebuiltSkipRealise: true,
      skipGc: true,
      anydbPlan: async () => new Map(),
      hostSwitch: async (name, ip, port) => {
        seen.push(['switch', name, ip, port])
      },
      diskSync: async (ip, port, name) => {
        seen.push(['sync', name, ip, port])
        return [[], false]
      },
      hostToolEnsure: async (name, ip, port) => {
        seen.push(['tool', name, ip, port])
      }
    }

  await hostDeployLi(
    [
      host('v6-only', '', '2001:db8::10', 2222),
      host('v6-ws-v4', '   ', ' 2001:db8::12 ', 2222),
      host('dual', '192.0.2.20', '2001:db8::20', 22)
    ],
    [
      [
        OPT_PREBUILT,
        ['/nix/store/fake-v6', '/nix/store/fake-ws', '/nix/store/fake-dual']
      ]
    ],
    deps
  )

  expect(seen).toEqual([
    ['switch', 'v6-only', '2001:db8::10', 2222],
    ['sync', 'v6-only', '2001:db8::10', 2222],
    ['tool', 'v6-only', '2001:db8::10', 2222],
    ['switch', 'v6-ws-v4', '2001:db8::12', 2222],
    ['sync', 'v6-ws-v4', '2001:db8::12', 2222],
    ['tool', 'v6-ws-v4', '2001:db8::12', 2222],
    ['switch', 'dual', '192.0.2.20', 22],
    ['sync', 'dual', '192.0.2.20', 22],
    ['tool', 'dual', '192.0.2.20', 22]
  ])

  for (const bad of [
    host('no-ip', '', '', 22),
    host('blank-ip', '   ', '\t\n', 22)
  ]) {
    seen.length = 0
    await expect(
      hostDeployLi(
        [host('ok-first', '192.0.2.30', '', 22), bad],
        [[OPT_PREBUILT, ['/nix/store/fake-ok', '/nix/store/fake-bad']]],
        deps
      )
    ).rejects.toThrow('Missing deploy IP for host: ' + bad[0])
    expect(seen).toEqual([])
  }
})

test('hostSwitch keeps ssh targets unbracketed while bracketing IPv6 for nix-copy-closure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'deploy-ipv6-')),
    key_path = join(dir, 'id_ed25519'),
    shell_calls = []
  globalThis.__opsTestDeployCalls = shell_calls
  try {
    await writeFile(key_path, 'dummy-key')
    const built = await Bun.build({
        entrypoints: [import.meta.dirname + '/../nix/lib/deploy.js'],
        target: 'bun',
        plugins: [
          {
            name: 'offline-deploy-ssh',
            setup(build) {
              build.onResolve(
                {
                  filter:
                    /^(lib\/host\/flat\.js|lib\/zx\.js|\.\/anydbSrvConfig\.js|\.\/build\.js|\.\/host\.js|\.\/path\.js|\.\/sync\.js)$/
                },
                ({ path }) => ({ path, namespace: 'stub' })
              )
              build.onLoad({ filter: /.*/, namespace: 'stub' }, ({ path }) => {
                if (path === 'lib/host/flat.js') {
                  return {
                    contents:
                      'export const HOST_NAME=0,HOST_IPV4=1,HOST_IPV6=4,HOST_PORT=9',
                    loader: 'js'
                  }
                }
                if (path === 'lib/zx.js') {
                  return {
                    contents: [
                      'const zx = (strings, ...values) => {',
                      '  const call = { cmd: strings.join(""), strings: [...strings], values, stdin: "" }',
                      '  globalThis.__opsTestDeployCalls.push(call)',
                      '  const proc = Promise.resolve({ exitCode: 0, stdout: "/nix/store/current\\n", stderr: "" })',
                      '  proc.quiet = () => proc',
                      '  proc.nothrow = () => proc',
                      '  proc.stdin = { write: (s) => { call.stdin += s }, end: () => {} }',
                      '  return proc',
                      '}',
                      'export default zx'
                    ].join('\n'),
                    loader: 'js'
                  }
                }
                if (path === './path.js') {
                  return {
                    contents:
                      'export const SSH_KEY = ' + JSON.stringify(key_path),
                    loader: 'js'
                  }
                }
                if (path === './anydbSrvConfig.js') {
                  return {
                    contents: 'export const srvSwitchCheck=""',
                    loader: 'js'
                  }
                }
                if (path === './build.js') {
                  return {
                    contents: 'export const sysBuild=async()=>[]',
                    loader: 'js'
                  }
                }
                if (path === './host.js') {
                  return {
                    contents: 'export const hostMeshIp=()=>""',
                    loader: 'js'
                  }
                }
                return {
                  contents:
                    'export const SYNC_CHANGED_LI=0,SYNC_MISE_CHANGED=1,anydbPlan=async()=>new Map(),diskSync=async()=>[[],false]',
                  loader: 'js'
                }
              })
            }
          }
        ]
      }),
      { hostDeployLi: deployRun, OPT_PREBUILT: optPrebuilt } = await import(
        'data:text/javascript;base64,' +
          Buffer.from(await built.outputs[0].arrayBuffer()).toString('base64')
      )

    await deployRun(
      [
        host('v6-raw', '', '2001:db8::10', 2222),
        host('v6-bracket', '', '[2001:db8::11]', 2200),
        host('v4-only', '192.0.2.20', '', 22)
      ],
      [
        [
          optPrebuilt,
          [
            '/nix/store/next-v6-raw',
            '/nix/store/next-v6-bracket',
            '/nix/store/next-v4'
          ]
        ]
      ],
      {
        prebuiltSkipRealise: true,
        skipGc: true,
        anydbPlan: async () => new Map(),
        diskSync: async () => [[], false],
        hostToolEnsure: async () => {}
      }
    )

    const ssh_targets = shell_calls
        .filter((c) => c.strings[0]?.startsWith('ssh -p '))
        .map((c) => [c.values[0], c.values[2]]),
      copy_targets = shell_calls
        .filter((c) => c.strings[1]?.includes('nix-copy-closure'))
        .map((c) => [c.values[0], c.values[1], c.values[2]])

    expect(ssh_targets).toEqual([
      [2222, 'root@2001:db8::10'],
      [2222, 'root@2001:db8::10'],
      [2200, 'root@2001:db8::11'],
      [2200, 'root@2001:db8::11'],
      [22, 'root@192.0.2.20'],
      [22, 'root@192.0.2.20']
    ])
    expect(copy_targets).toEqual([
      [
        expect.stringContaining('-p 2222 '),
        'root@[2001:db8::10]',
        '/nix/store/next-v6-raw'
      ],
      [
        expect.stringContaining('-p 2200 '),
        'root@[2001:db8::11]',
        '/nix/store/next-v6-bracket'
      ],
      [
        expect.stringContaining('-p 22 '),
        'root@192.0.2.20',
        '/nix/store/next-v4'
      ]
    ])
  } finally {
    delete globalThis.__opsTestDeployCalls
    await rm(dir, { recursive: true, force: true })
  }
})
