import read from '@1-/read'
import errorCode from './errorCode.js'
import pgWait from './pgWait.js'
import { SQL } from 'bun'
import lifetime from './lifetime.js'

const CONNECT_SEC = 8,
  CLOSE_SEC = 2

// Each service owns its connection and credentials. A timer job runs only once.
export default async (name, check, run, daemon = false) => {
  let db
  try {
    const [url, config] = JSON.parse(
        await read(process.env.CREDENTIALS_DIRECTORY + '/config.json')
      ),
      preflight = process.argv.length === 3 && process.argv[2] === '--check'
    if (!url || !config?.length || (!preflight && process.argv.length !== 2))
      throw Error('Invalid service settings')
    db = new SQL(url, { max: 1, connectionTimeout: CONNECT_SEC })
    await pgWait(db.unsafe('SET statement_timeout=15000'))
    if (preflight) await check(db, config)
    else if (daemon) await lifetime(run.bind(null, db, config))
    else await run(db, config)
  } catch (err) {
    console.error(
      name,
      'stopped',
      errorCode(err),
      /^[0-9A-Z]{5}$/.test(err?.errno) ? err.errno : ''
    )
    process.exitCode = 1
  } finally {
    await db?.close({ timeout: CLOSE_SEC })
  }
}
