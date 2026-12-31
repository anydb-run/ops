import { expect, test } from 'bun:test'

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
      host('dual', '192.0.2.20', '2001:db8::20', 22)
    ],
    [[OPT_PREBUILT, ['/nix/store/fake-v6', '/nix/store/fake-dual']]],
    deps
  )

  expect(seen).toEqual([
    ['switch', 'v6-only', '2001:db8::10', 2222],
    ['sync', 'v6-only', '2001:db8::10', 2222],
    ['tool', 'v6-only', '2001:db8::10', 2222],
    ['switch', 'dual', '192.0.2.20', 22],
    ['sync', 'dual', '192.0.2.20', 22],
    ['tool', 'dual', '192.0.2.20', 22]
  ])
})
