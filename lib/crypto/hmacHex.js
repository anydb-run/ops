import hex from './hex.js'
import utf8 from './utf8.js'

export default async (secret, msg) => {
  const key = await crypto.subtle.importKey(
      'raw',
      utf8(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    ),
    sig = await crypto.subtle.sign('HMAC', key, utf8(msg))
  return hex(new Uint8Array(sig))
}
