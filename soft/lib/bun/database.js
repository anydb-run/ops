import read from '@1-/read'
import pgConnUrl from 'lib/db/pgConnUrl.js'
import { SQL } from 'bun'
import { randomBytes } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { sqlSplit } from 'lib/db/sqlScan.js'

const passwordLoad = async (path, create) => {
    if (create && !(await Bun.file(path).exists()))
      await writeFile(path, Buffer.from(randomBytes(32).toString('hex')), {
        flag: 'wx',
        mode: 0o600
      })
    const password = (await read(path)).trim()
    if (!/^[0-9a-f]{64}$/.test(password)) throw Error('Invalid runner config')
    return password
  },
  runnerUrl = (origin, role, password) => {
    // Preserve the cluster routing prefix used by the PostgreSQL gateway.
    const user = origin.user.slice(0, origin.user.lastIndexOf('.') + 1) + role
    return pgConnUrl({ ...origin, user, password })
  },
  roleExists = async (tx, role) => {
    const [row] = await tx`select rolcanlogin and not (
        rolsuper or rolcreaterole or rolcreatedb or rolreplication or rolbypassrls or
        exists (select from pg_auth_members where member=r.oid or roleid=r.oid)
      ) as allowed from pg_roles r where rolname=${role}`
    if (!row) return false
    if (row.allowed !== true) throw Error('Unexpected database role')
    return true
  },
  loginCheck = async (url, role) => {
    const runner = new SQL(url, { max: 1, connectionTimeout: 8 })
    try {
      const [row] = await runner`select current_user as name`
      if (row.name !== role) throw Error('Unexpected login')
    } finally {
      await runner.close({ timeout: 1 })
    }
  }

// Only a new role may generate a password. Existing roles require the original file.
export default async (init, origin, role, password_path, sql_path, grant) => {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(role)) throw Error('Invalid database role')
  if (!init)
    return runnerUrl(origin, role, await passwordLoad(password_path, false))
  const statement_li = sqlSplit(await read(sql_path)),
    admin = new SQL(pgConnUrl(origin), { max: 1 })
  try {
    return await admin.begin(async (tx) => {
      const exists = await roleExists(tx, role),
        password = await passwordLoad(password_path, !exists),
        url = runnerUrl(origin, role, password)
      if (exists) await loginCheck(url, role)
      else
        await tx.unsafe(
          'CREATE ROLE ' + role + " LOGIN PASSWORD '" + password + "'"
        )
      for (const statement of statement_li) await tx.unsafe(statement)
      await grant(tx)
      return url
    })
  } finally {
    await admin.close({ timeout: 2 })
  }
}
