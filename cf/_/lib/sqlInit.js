import { join } from 'node:path'
import { confRelPath } from 'lib/conf.js'
import { SQL_FILE, SQL_STMT_LI, sqlDirScan } from 'lib/db/sqlScan.js'

const DEFAULT_HD_BINDING = 'HYPERDRIVE',
  SSH_RUNNER =
    "import { SQL } from 'bun';" +
    'const raw = await new Response(Bun.stdin.stream()).text(),' +
    '[conn_url, file_li] = JSON.parse(raw),' +
    'db = new SQL(conn_url);' +
    'try {' +
    'for (const [rel, stmt_li] of file_li) {' +
    'for (const stmt of stmt_li) await db.unsafe(stmt);' +
    "console.log('sql init ' + rel + ' (' + stmt_li.length + ' statements)');" +
    '}' +
    '} finally { await db.close(); }',
  sqlExecDirect = async (conn_url, file_li) => {
    const { SQL } = await import('bun'),
      db = new SQL(conn_url)
    let stmt_count = 0
    try {
      for (const item of file_li) {
        const rel = item[SQL_FILE],
          stmt_li = item[SQL_STMT_LI]
        for (const stmt of stmt_li) {
          await db.unsafe(stmt)
        }
        stmt_count += stmt_li.length
        console.log('sql init ' + rel + ' (' + stmt_li.length + ' statements)')
      }
    } finally {
      await db.close()
    }
    return [file_li.length, stmt_count]
  },
  shellQuote = (str) => "'" + str.replaceAll("'", "'\\''") + "'",
  sqlExecSsh = async (ssh_host, conn_url, file_li) => {
    const payload = JSON.stringify([conn_url, file_li]),
      proc = Bun.spawn(['ssh', ssh_host, 'bun -e ' + shellQuote(SSH_RUNNER)], {
        stdin: new TextEncoder().encode(payload),
        stdout: 'inherit',
        stderr: 'inherit'
      }),
      exit_code = await proc.exited
    if (exit_code !== 0) {
      throw new Error(
        'Remote SQL init failed on ' + ssh_host + ' (exit ' + exit_code + ')'
      )
    }
    let stmt_count = 0
    file_li.forEach((item) => {
      stmt_count += item[SQL_STMT_LI].length
    })
    return [file_li.length, stmt_count]
  }

export const pgConnUrl = (origin) => {
    const { host, port = 5432, database, user, password } = origin
    return (
      'postgresql://' +
      encodeURIComponent(user) +
      ':' +
      encodeURIComponent(password) +
      '@' +
      host +
      ':' +
      port +
      '/' +
      encodeURIComponent(database) +
      '?sslmode=require'
    )
  },
  workerSqlConfResolve = (cfg, binding_name = '') => {
    const { hyperdrive } = cfg
    if (!hyperdrive) {
      throw new Error('Missing hyperdrive config in wrangler.js')
    }
    const raw_li = Array.isArray(hyperdrive) ? hyperdrive : [hyperdrive],
      entry_li = raw_li.map((item) =>
        typeof item === 'string'
          ? [DEFAULT_HD_BINDING, item]
          : [item.binding ?? DEFAULT_HD_BINDING, item.conf ?? '']
      ),
      found = binding_name
        ? entry_li.find(([binding, conf]) => binding === binding_name && conf)
        : entry_li.find(([, conf]) => Boolean(conf))
    if (!found) {
      throw new Error(
        'No hyperdrive conf found' +
          (binding_name ? ' for binding: ' + binding_name : '')
      )
    }
    return found[1]
  },
  workerSqlInit = async (worker_dir, cfg, ssh_host = '', binding_name = '') => {
    const file_li = await sqlDirScan(join(worker_dir, 'src'))
    if (file_li.length === 0) return [0, 0]
    const conf_path = workerSqlConfResolve(cfg, binding_name),
      db_rel = confRelPath('cloud/tidb', conf_path),
      origin = (await import('conf/' + db_rel)).default,
      conn_url = pgConnUrl(origin)
    return ssh_host
      ? await sqlExecSsh(ssh_host, conn_url, file_li)
      : await sqlExecDirect(conn_url, file_li)
  }
