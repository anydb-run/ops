export const duration = (ms) =>
    ms < 1000 ? Math.floor(ms) + ' ms' : (ms / 1000).toFixed(1) + ' s',
  size = (bytes) => {
    if (bytes < 1000) return bytes + ' B'
    if (bytes < 1e6) return (bytes / 1000).toFixed(2) + ' KB'
    return (bytes / 1e6).toFixed(2) + ' MB'
  },
  progress = (done, total, remaining, width) => {
    const ratio = Math.min(1, done / total),
      length = width >= 76 ? 20 : 8,
      fill = Math.floor(ratio * length),
      bar = '━'.repeat(fill) + '─'.repeat(length - fill),
      eta = remaining != null && done < total ? duration(remaining) : '—'
    return (
      bar +
      ' ' +
      Math.floor(100 * ratio) +
      '%  ' +
      done +
      '/' +
      total +
      '  ETA ' +
      eta
    )
  }
