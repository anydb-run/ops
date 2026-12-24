import pgOpen from '@anydb.run/pg'
import { DEFAULT_HD_BINDING } from '../../db/pg/binding.js'

// Serialize whole transactions on a single socket, not just individual statements.
const d1SqlWrap = (db) => {
    let tail = Promise.resolve()
    const run = (fn) => {
        const result = tail.then(fn)
        tail = result.catch(() => {})
        return result
      },
      sql = (strings, ...args) => sql.unsafe(...d1TemplateBuild(strings, args))
    sql.unsafe = (text, args = []) => {
      let raw = false
      const result = run(async () => {
        const stmt = db.prepare(text),
          bound = args.length ? stmt.bind(...args) : stmt
        if (raw) return bound.raw()
        const { results } = await bound.all()
        return results
      })
      result.values = () => {
        raw = true
        return result
      }
      return result
    }
    sql.begin = (fn) => run(() => db.begin((tx) => fn(d1SqlWrap(tx))))
    sql.end = () => run(() => db.end())
    return sql
  },
  d1TemplateBuild = (string_li, value_li) => {
    let text = string_li[0]
    for (let i = 0; i < value_li.length; ++i) {
      text += '$' + (i + 1) + string_li[i + 1]
    }
    return [text, value_li]
  },
  cfEnvGet = () => import('cloudflare:workers')

export const pgRunner =
    (envGet, binding = DEFAULT_HD_BINDING) =>
    async (fn) => {
      const { env, waitUntil } = await envGet(),
        target = env[binding]
      if (!target) throw new Error('Missing binding: ' + binding)
      const sql = d1SqlWrap(await pgOpen(target))
      try {
        return await fn(sql)
      } finally {
        if (waitUntil) waitUntil(sql.end())
        else await sql.end()
      }
    },
  pgBind = (binding) => pgRunner(cfEnvGet, binding)
