// Keep strings and dollar-quoted bodies atomic until we know their SQL context.
const TOKEN_RE =
    /--[^\n]*|\/\*[^]*?\*\/|(\$(?:[a-z_]\w*)?\$)[^]*?\1|'(?:''|[^'])*'|"(?:""|[^"])*"|[a-z_][\w$]*|[^\s]/gi,
  tokens = (text) => {
    const items = []
    for (const match of text.matchAll(TOKEN_RE)) {
      const raw = match[0]
      if (raw.startsWith('--') || raw.startsWith('/*')) continue
      items.push([
        raw.startsWith('"')
          ? raw.slice(1, -1).replaceAll('""', '"')
          : raw.toLowerCase(),
        match.index,
        raw,
        match[1]
      ])
    }
    return items
  },
  body = ([, , raw, tag]) => {
    if (tag) return raw.slice(tag.length, -tag.length)
    if (raw.startsWith("'")) return raw.slice(1, -1).replaceAll("''", "'")
  },
  nameAt = (items, index) =>
    items[index + 1]?.[0] === '.'
      ? items[index][0] + '.' + items[index + 2]?.[0]
      : items[index]?.[0],
  // Filter overloads by argument count without guessing PostgreSQL types.
  arity = (items, open) => {
    let count = 0,
      defaults = 0,
      depth = 0
    for (let i = open + 1; i < items.length; ++i) {
      const word = items[i][0]
      if (depth === 0) {
        if (word === ')') return [count - defaults, count]
        if (word === 'variadic' || word === 'out') break
        if (!count || word === ',') ++count
        if (word === 'default' || word === '=') ++defaults
      }
      if (word === '(' || word === '[') ++depth
      if (word === ')' || word === ']') --depth
    }
    return [0, Infinity]
  },
  calls = (items, refs) => {
    for (let i = 0; i < items.length; i++) {
      const [word] = items[i],
        prev = items[i - 1]?.[0]
      if (prev === 'do' || prev === 'execute') {
        const sql = body(items[i])
        if (sql) calls(tokens(sql), refs)
      }
      if (prev === '.' || !/^[a-z_]/i.test(word)) continue
      const open = i + (items[i + 1]?.[0] === '.' ? 3 : 1)
      if (items[open]?.[0] === '(') {
        const count =
          prev === 'function' || prev === 'procedure'
            ? 0
            : arity(items, open)[1]
        refs.push([nameAt(items, i), count])
      }
    }
  },
  statement = (path, text, items, defs, roots) => {
    if (!items.length) return
    const command = items[0][0],
      kind = items[1]?.[0] === 'or' ? 3 : 1
    if (command !== 'create' || items[kind]?.[0] !== 'function') {
      // Triggers, views, defaults and executable statements can invoke functions.
      if (!['drop', 'comment', 'alter', 'grant', 'revoke'].includes(command))
        calls(items, roots)
      return
    }
    const name = nameAt(items, kind + 1),
      refs = [],
      line = text.slice(0, items[kind + 1][1]).split('\n').length,
      open = kind + 2 + (items[kind + 2]?.[0] === '.' ? 2 : 0)
    defs.push([name, refs, [path, line, name], arity(items, open)])
    const as = items.findIndex(([word]) => word === 'as')
    if (as >= 0 && items[as + 1]) {
      const code = body(items[as + 1])
      if (code != null) calls(tokens(code), refs)
    }
    // Include parameter defaults and SQL-language RETURN expressions, excluding the declaration.
    calls(items.slice(open), refs)
  }

export default (files, queries) => {
  const defs = [],
    roots = []
  for (const [path, text] of files) {
    if (!path.endsWith('.sql')) continue
    let items = []
    for (const token of tokens(text)) {
      if (token[0] !== ';') items.push(token)
      else {
        statement(path, text, items, defs, roots)
        items = []
      }
    }
    statement(path, text, items, defs, roots)
  }
  for (const query of queries) calls(tokens(query), roots)
  const live = new Set()
  for (const [target, count] of roots) {
    for (const [name, refs, info, [min, max]] of defs) {
      if (live.has(info) || (name !== target && !name.endsWith('.' + target)))
        continue
      if (count !== Infinity && (count < min || count > max)) continue
      live.add(info)
      roots.push(...refs)
    }
  }
  return defs.map(([, , info]) => info).filter((info) => !live.has(info))
}
