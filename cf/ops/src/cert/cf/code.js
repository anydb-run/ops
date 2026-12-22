import hexEnc from 'lib/crypto/hex.js'

// Append new provider statuses. Never reorder or recycle a persisted number.
export const HOST = [
    'unknown',
    'pending',
    'active',
    'blocked',
    'deleted',
    'active_redeploying',
    'moved',
    'pending_deletion',
    'pending_blocked',
    'pending_migration',
    'pending_provisioned',
    'test_pending',
    'test_active',
    'test_active_apex',
    'test_blocked',
    'test_failed',
    'provisioned'
  ],
  SSL = [
    'unknown',
    'pending_validation',
    'pending_issuance',
    'pending_deployment',
    'active',
    'validation_timed_out',
    'expired',
    'initializing',
    'deleted',
    'pending_deletion',
    'pending_expiration',
    'initializing_timed_out',
    'issuance_timed_out',
    'deployment_timed_out',
    'deletion_timed_out',
    'pending_cleanup',
    'staging_deployment',
    'staging_active',
    'deactivating',
    'inactive',
    'backup_issued',
    'holding_deployment'
  ],
  encode = (codes, status) => Math.max(0, codes.indexOf(status)),
  decode = (codes, id) => codes[id] ?? codes[0],
  // Cloudflare identifiers are 128-bit UUIDs; BYTEA keeps all 16 bytes.
  uuidBuf = (uuid) => {
    const hex = String(uuid).replaceAll('-', '').toLowerCase(),
      out = new Uint8Array(16)
    if (hex.length !== 32 || /[^0-9a-f]/.test(hex)) throw Error('Invalid UUID')
    for (let i = 0; i < 16; ++i) {
      out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
    }
    return out
  },
  uuidHex = (buf) => hexEnc(buf),
  uuidText = (buf) => {
    const hex = hexEnc(buf)
    return [
      hex.slice(0, 8),
      hex.slice(8, 12),
      hex.slice(12, 16),
      hex.slice(16, 20),
      hex.slice(20)
    ].join('-')
  }
