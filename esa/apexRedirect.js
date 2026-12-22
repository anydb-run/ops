const HTTPS = 'https://',
  ORIGIN = HTTPS + APEX

export default {
  fetch: async ({ url }) =>
    Response.redirect(ORIGIN + url.slice(url.indexOf('/', HTTPS.length)), 301)
}
