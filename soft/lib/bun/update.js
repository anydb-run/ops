import read from '@1-/read'
import errorCode from './errorCode.js'
import { parseArgs } from 'node:util'
import build from './build.js'

export default async (name, host, prepare) => {
  const { values } = parseArgs({
      options: {
        sql: { type: 'boolean' },
        check: { type: 'boolean' },
        'dry-run': { type: 'boolean' }
      }
    }),
    file = await build(name)
  if (!/^[a-z0-9-]+$/.test(host) || host.startsWith('-'))
    throw Error('Invalid SSH host')
  console.log(host, name, file.size, 'bytes')
  if (values['dry-run']) return
  try {
    const settings = await prepare(!!values.sql),
      script = await read(import.meta.dirname + '/install.sh'),
      command =
        "bash -c '" +
        script.replaceAll("'", "'\\''") +
        "' -- " +
        [host, name, values.check ? 'check' : 'install', file.size].join(' '),
      proc = Bun.spawn(
        [
          'ssh',
          '-o',
          'BatchMode=yes',
          '-o',
          'ConnectTimeout=25',
          host,
          command
        ],
        {
          stdin: new Blob([JSON.stringify(settings), '\n', file]),
          stdout: 'inherit',
          stderr: 'inherit'
        }
      )
    if (await proc.exited) throw Error('Remote install failed')
  } catch (err) {
    console.error('Deployment stopped', errorCode(err))
    process.exitCode = 1
  }
}
