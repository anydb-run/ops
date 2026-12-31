const fraction = (done, total, remaining, width = Infinity) => {
  const percent = Math.min(100, Math.floor((100 * done) / total)) + '%',
    count = done + '/' + total,
    text = percent + '  ' + count
  if (remaining == null || done >= total) return text
  const seconds = Math.ceil(remaining / 1000),
    minutes = Math.floor(seconds / 60),
    eta = (minutes ? minutes + '分' : '') + (seconds % 60) + '秒',
    full = text + '  预计剩余 ' + eta
  if (Bun.stringWidth(full) <= width) return full
  const compact = count + ' ~' + seconds + 's',
    short = percent + ' ' + compact
  return Bun.stringWidth(short) <= width ? short : compact
}

export const duration = (ms) =>
    ms < 1000 ? Math.floor(ms) + ' ms' : (ms / 1000).toFixed(1) + ' s',
  size = (bytes) => {
    if (bytes < 1000) return bytes + ' B'
    if (bytes < 1e6) return (bytes / 1000).toFixed(2) + ' KB'
    return (bytes / 1e6).toFixed(2) + ' MB'
  },
  estimate = (elapsed, samples, left) =>
    elapsed >= 1000 && samples > 0 && left > 0
      ? (elapsed * left) / samples
      : null,
  progress = (done, total, remaining, width) => {
    // Keep the bar width stable as counts and remaining time change.
    const length = width >= 60 ? 20 : width >= 48 ? 8 : 0
    if (!length) return fraction(done, total, remaining, width)
    const fill = Math.floor(Math.min(1, done / total) * length),
      bar = '━'.repeat(fill) + '─'.repeat(length - fill)
    return bar + ' ' + fraction(done, total, remaining, width - length - 1)
  }
