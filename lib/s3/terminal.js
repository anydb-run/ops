const move = (rows) => (rows < 0 ? '\x1b[' + -rows + 'A' : '\n'.repeat(rows)),
  fit = (line, width) => {
    if (Bun.stringWidth(line) <= width) return line
    let value = ''
    for (const ch of line) {
      if (Bun.stringWidth(value + ch) >= width) break
      value += ch
    }
    return value + '…'
  }

// The cursor rests on the blank line immediately below the panel.
export default (out) => {
  let previous = [],
    columns = out.columns
  return (lines = [], logs = []) => {
    // A narrower window can wrap the previous panel onto additional rows.
    if (out.columns && out.columns < columns) {
      const height = previous.reduce(
        (sum, line) => sum + Math.ceil(Bun.stringWidth(line) / out.columns),
        0
      )
      previous = Array(height).fill('')
    }
    columns = out.columns
    const width = columns - 1,
      next = lines.map((line) => fit(line, width)),
      rows = logs.length ? logs.concat(next) : next,
      height = Math.max(previous.length, rows.length)
    let cursor = previous.length,
      patch = ''
    for (let i = 0; i < height; ++i) {
      if (rows[i] === previous[i]) continue
      patch += move(i - cursor) + (rows[i] ?? '') + '\x1b[K\r'
      cursor = i
    }
    previous = next
    // Terminals without synchronized output still get one write and no blank frame.
    if (patch)
      out.write(
        '\x1b[?2026h' + patch + move(rows.length - cursor) + '\x1b[?2026l'
      )
  }
}
