import { createConnection, createServer } from 'node:net'
import { sleep } from 'bun'

const SSH_OPT_LI = [
    '-N',
    '-o',
    'BatchMode=yes',
    '-o',
    'ControlMaster=no',
    '-o',
    'ControlPath=none',
    '-o',
    'ExitOnForwardFailure=yes',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=3'
  ],
  READY_TIMEOUT_MS = 15000,
  READY_POLL_MS = 100,
  portFree = () =>
    new Promise((resolve, reject) => {
      const server = createServer()
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address()
        server.close(() => resolve(port))
      })
    }),
  portOpen = (port) =>
    new Promise((resolve) => {
      const socket = createConnection({ host: '127.0.0.1', port })
      socket.once('connect', () => {
        socket.destroy()
        resolve(true)
      })
      socket.once('error', () => resolve(false))
    })

export default async (ssh_host, host, port) => {
  const local_port = await portFree(),
    proc = Bun.spawn(
      [
        'ssh',
        ...SSH_OPT_LI,
        '-L',
        '127.0.0.1:' + local_port + ':' + host + ':' + port,
        ssh_host
      ],
      { stdout: 'ignore', stderr: 'pipe' }
    ),
    close = () => {
      process.off('exit', close)
      if (proc.exitCode === null) proc.kill()
      proc.unref()
    }
  process.once('exit', close)
  const deadline = Date.now() + READY_TIMEOUT_MS
  while (proc.exitCode === null && Date.now() < deadline) {
    if (await portOpen(local_port)) return [local_port, close]
    await sleep(READY_POLL_MS)
  }
  const reason = proc.exitCode === null ? 'SSH 隧道就绪超时 ' : 'SSH 隧道失败 '
  close()
  const detail = (await new Response(proc.stderr).text()).trim()
  throw Error(reason + ssh_host + (detail ? ' · ' + detail : ''))
}
