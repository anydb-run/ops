// This module runs on the edge. Only the host and explicit exceptions are inlined.
const except = new Set(EXCEPT)
export default (request) => {
  const url = new URL(request.url)
  if (!url.hostname.endsWith('.' + APEX) || except.has(url.hostname))
    return fetch(request)
  url.protocol = 'https:'
  url.hostname = APEX
  url.port = ''
  return Response.redirect(url.href, 301)
}
