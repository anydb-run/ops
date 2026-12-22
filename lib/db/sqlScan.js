import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const SKIP_DIR_SET = new Set(['node_modules', '.git', '.wrangler']),
  DOLLAR_TAG_RE = /^\$[A-Za-z_0-9]*\$/,
  pathDepth = (rel) => rel.split('/').length,
  sqlWalk = async (root_dir, cur_dir, out_li) => {
    const entry_li = await readdir(cur_dir, { withFileTypes: true })
    for (const entry of entry_li) {
      if (entry.isDirectory()) {
        if (SKIP_DIR_SET.has(entry.name)) continue
        await sqlWalk(root_dir, join(cur_dir, entry.name), out_li)
        continue
      }
      if (!entry.name.endsWith('.sql')) continue
      const full_path = join(cur_dir, entry.name),
        rel = full_path.slice(root_dir.length + 1).replaceAll('\\', '/')
      out_li.push([rel, full_path])
    }
  }

export const SQL_FILE = 0,
  SQL_STMT_LI = 1,
  sqlSplit = (text) => {
    const stmt_li = [],
      len = text.length
    let buf = '',
      i = 0,
      in_single = false,
      dollar_tag = ''
    while (i < len) {
      const ch = text[i],
        next = text[i + 1]
      if (dollar_tag) {
        if (text.startsWith(dollar_tag, i)) {
          buf += dollar_tag
          i += dollar_tag.length
          dollar_tag = ''
          continue
        }
        buf += ch
        ++i
        continue
      }
      if (in_single) {
        if (ch === "'" && next === "'") {
          buf += "''"
          i += 2
          continue
        }
        if (ch === "'") in_single = false
        buf += ch
        ++i
        continue
      }
      if (ch === '-' && next === '-') {
        const nl = text.indexOf('\n', i + 2)
        i = nl === -1 ? len : nl + 1
        continue
      }
      if (ch === '/' && next === '*') {
        const end = text.indexOf('*/', i + 2)
        i = end === -1 ? len : end + 2
        buf += ' '
        continue
      }
      if (ch === "'") {
        in_single = true
        buf += ch
        ++i
        continue
      }
      if (ch === '$') {
        const tag_match = DOLLAR_TAG_RE.exec(text.slice(i))
        if (tag_match) {
          dollar_tag = tag_match[0]
          buf += dollar_tag
          i += dollar_tag.length
          continue
        }
      }
      if (ch === ';') {
        const stmt = buf.trim()
        if (stmt) stmt_li.push(stmt)
        buf = ''
        ++i
        continue
      }
      buf += ch
      ++i
    }
    const tail = buf.trim()
    if (tail) stmt_li.push(tail)
    return stmt_li
  },
  sqlDirScan = async (root_dir) => {
    const path_li = []
    await sqlWalk(root_dir, root_dir, path_li)
    path_li.sort(([a], [b]) => {
      const depth_diff = pathDepth(a) - pathDepth(b)
      if (depth_diff !== 0) return depth_diff
      return a < b ? -1 : a > b ? 1 : 0
    })
    const out_li = []
    for (const [rel, full_path] of path_li) {
      const raw = await readFile(full_path, 'utf8'),
        stmt_li = sqlSplit(raw)
      if (stmt_li.length > 0) out_li.push([rel, stmt_li])
    }
    return out_li
  }
