const TRAIL_DOT_RE = /\.+$/

export default (domain) =>
  String(domain ?? '')
    .trim()
    .replace(TRAIL_DOT_RE, '')
    .toLowerCase()
