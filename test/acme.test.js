import { describe, expect, test } from 'bun:test'
import FREESSL from 'conf/cert/FREESSL.js'
import {
  b64uDecode,
  b64uEncode,
  derToPem,
  pemFirst,
  pemToDer
} from 'lib/acme/b64.js'
import { CSR_DER_B64U, CSR_KEY, csrCreate } from 'lib/acme/csr.js'
import {
  ACCT_KEY,
  ACCT_THUMB,
  accountKeyImport,
  dns01Val,
  jwsSign
} from 'lib/acme/jws.js'
import { CERT_END_MS, CERT_START_MS, certValidity } from 'lib/acme/x509.js'
import {
  derBitStr,
  derInt,
  derOid,
  derSeq,
  derTag,
  derUtf8
} from 'lib/acme/derEncode.js'

describe('acme b64 and pem', () => {
  test('round-trips base64url and PEM blocks', () => {
    const raw = Uint8Array.of(0, 1, 2, 250, 251, 252, 255),
      enc = b64uEncode(raw)
    expect(enc.includes('=')).toBe(false)
    expect(enc.includes('+')).toBe(false)
    expect(enc.includes('/')).toBe(false)
    expect(b64uDecode(enc)).toEqual(raw)
    const pem = derToPem(raw, 'TEST'),
      chain = pem + '\n' + derToPem(Uint8Array.of(9, 8), 'TEST')
    expect(pemFirst(chain)).toBe(pem.trim())
    expect(pemToDer(pem)).toEqual(raw)
  })
})

describe('acme csrCreate', () => {
  test('generates valid ECDSA P-256 key and PKCS#10 CSR with root+wildcard SAN', async () => {
    const res = await csrCreate('anydb.run'),
      key_pem = res[CSR_KEY],
      csr_der = b64uDecode(res[CSR_DER_B64U])
    expect(key_pem.startsWith('-----BEGIN PRIVATE KEY-----')).toBe(true)
    expect(csr_der[0]).toBe(0x30)
    const text = new TextDecoder().decode(csr_der)
    expect(text.includes('anydb.run')).toBe(true)
    expect(text.includes('*.anydb.run')).toBe(true)
    // verify generated key is valid PKCS#8 P-256
    const imported = await crypto.subtle.importKey(
      'pkcs8',
      pemToDer(key_pem),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign']
    )
    expect(imported.type).toBe('private')
  })
})

describe('acme jws', () => {
  test('imports real FREESSL RSA key, computes dns-01 digest, and signs JWS', async () => {
    const [acct_pem, acct_url] = FREESSL,
      imported = await accountKeyImport(acct_pem),
      key = imported[ACCT_KEY],
      thumb = imported[ACCT_THUMB]
    expect(thumb.length).toBeGreaterThan(20)
    const txt_val = await dns01Val('sample-token', thumb)
    expect(txt_val.length).toBe(43)
    const raw_jws = await jwsSign(
        key,
        acct_url,
        'https://acme.litessl.com/acme/v2/new-order',
        'nonce-123',
        null
      ),
      parsed = JSON.parse(raw_jws)
    expect(parsed.payload).toBe('')
    expect(parsed.signature.length).toBeGreaterThan(100)
    const prot = JSON.parse(
      new TextDecoder().decode(b64uDecode(parsed.protected))
    )
    expect(prot.alg).toBe('RS256')
    expect(prot.kid).toBe(acct_url)
    expect(prot.nonce).toBe('nonce-123')
  })
})

describe('acme x509 certValidity', () => {
  test('parses UTCTime and GeneralizedTime validity from DER cert structure', () => {
    const utc = (str) => derTag(0x17, new TextEncoder().encode(str)),
      gen = (str) => derTag(0x18, new TextEncoder().encode(str)),
      makeCert = (nb, na) =>
        derToPem(
          derSeq([
            derSeq([
              derTag(0xa0, derInt(Uint8Array.of(2))),
              derInt(Uint8Array.of(1)),
              derSeq([
                derOid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02])
              ]),
              derSeq([derUtf8('issuer')]),
              derSeq([nb, na])
            ]),
            derSeq([derOid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02])]),
            derBitStr(Uint8Array.of(1))
          ]),
          'CERTIFICATE'
        ),
      v1 = certValidity(makeCert(utc('261221000000Z'), utc('270321000000Z')))
    expect(v1[CERT_START_MS]).toBe(Date.UTC(2026, 11, 21, 0, 0, 0))
    expect(v1[CERT_END_MS]).toBe(Date.UTC(2027, 2, 21, 0, 0, 0))

    const v2 = certValidity(
      makeCert(gen('20261221000000Z'), gen('20500101000000Z'))
    )
    expect(v2[CERT_END_MS]).toBe(Date.UTC(2050, 0, 1, 0, 0, 0))
  })
})
