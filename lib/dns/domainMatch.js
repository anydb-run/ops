const TRAIL_DOT_RE = /\.$/,
  norm = (domain) =>
    String(domain ?? '')
      .trim()
      .toLowerCase()
      .replace(TRAIL_DOT_RE, '')

export default (cert_domain, target_domain) => {
  const base = norm(cert_domain),
    target = norm(target_domain)
  if (!base || !target) return false
  if (target === base) return true
  if (!target.endsWith('.' + base)) return false
  return !target.slice(0, -base.length - 1).includes('.')
}
