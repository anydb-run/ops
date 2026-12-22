import hex from './hex.js'
import utf8 from './utf8.js'

export default async (str) =>
  hex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(str))))
