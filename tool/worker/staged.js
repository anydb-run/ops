const git = (...args) => {
    const result = Bun.spawnSync(['git', ...args], { stderr: 'inherit' })
    if (!result.success) throw Error('git ' + args[0] + ' failed')
    return result.stdout.toString().split('\0').filter(Boolean)
  },
  workerPath = (path) =>
    path.startsWith('cf/') &&
    !path.startsWith('cf/_/') &&
    !path.startsWith('cf/test/') &&
    /\.(?:js|sql)$/.test(path),
  // Read object IDs, never working tree paths. Batch framing counts bytes, not characters.
  readIndex = (entries) => {
    const result = Bun.spawnSync(['git', 'cat-file', '--batch'], {
      stdin: Buffer.from(entries.map(([, id]) => id + '\n').join('')),
      stderr: 'inherit'
    })
    if (!result.success) throw Error('git cat-file failed')
    const data = result.stdout
    let pos = 0
    return new Map(
      entries.map(([path, id]) => {
        const end = data.indexOf(10, pos),
          [hash, kind, size] = data.toString('utf8', pos, end).split(' ')
        if (hash !== id || kind !== 'blob')
          throw Error('Missing staged file ' + path)
        pos = end + 1 + Number(size)
        const text = data.toString('utf8', end + 1, pos)
        ++pos
        return [path, text]
      })
    )
  }

export default (all) => {
  // With rename detection off both source and destination workers are checked.
  const changed = all
    ? []
    : git(
        'diff',
        '--cached',
        '--no-renames',
        '--name-only',
        '-z',
        '--',
        'cf/'
      ).filter(workerPath)
  if (!all && !changed.length) return []
  const entries = [],
    workers = new Set()
  for (const row of git('ls-files', '--stage', '-z', '--', 'cf/')) {
    const tab = row.indexOf('\t'),
      path = row.slice(tab + 1),
      [mode, id, stage] = row.slice(0, tab).split(' ')
    if (!mode.startsWith('100') || stage !== '0' || !workerPath(path)) continue
    entries.push([path, id])
    const root = /^(cf\/.+?)\/(?:src\/.+|wrangler\.js)$/.exec(path)?.[1]
    if (root) workers.add(root)
  }
  // Prefer the most specific owner if workers are nested.
  const roots = [...workers].sort((a, b) => b.length - a.length),
    owner = (path) => roots.find((root) => path.startsWith(root + '/')),
    selected = all ? roots : [...new Set(changed.map(owner).filter(Boolean))]
  if (!selected.length) return []
  const files = readIndex(
    entries.filter(([path]) => selected.includes(owner(path)))
  )
  return selected.map((root) => [
    root,
    new Map([...files].filter(([path]) => owner(path) === root))
  ])
}
