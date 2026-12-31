import { describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  anydbDeployTokenResolve,
  anydbWorkerDeploy
} from '../cf/_/lib/anydbDeploy.js'
import { sshHostBracket } from '../nix/lib/ssh.js'

const OPS_ROOT = join(import.meta.dirname, '..')

describe('RL10_07 anydb deploy auth and IPv6 scp/rsync bracketing', () => {
  test('anydbDeployTokenResolve reads ANYDB_API_TOKEN or a 0600 file and fails closed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'anydb-deploy-token-')),
      tokenFile = join(dir, 'api-token'),
      badFile = join(dir, 'bad-token')
    try {
      writeFileSync(tokenFile, ' file-tok \n', { mode: 0o600 })
      chmodSync(tokenFile, 0o600)
      writeFileSync(badFile, 'bad-tok\n', { mode: 0o644 })
      chmodSync(badFile, 0o644)

      expect(
        anydbDeployTokenResolve({ ANYDB_API_TOKEN: ' env-tok ' }, ' cli-tok ')
      ).toBe('cli-tok')
      expect(anydbDeployTokenResolve({ ANYDB_API_TOKEN: ' env-tok ' })).toBe(
        'env-tok'
      )
      expect(anydbDeployTokenResolve({ ANYDB_API_TOKEN_FILE: tokenFile })).toBe(
        'file-tok'
      )
      expect(anydbDeployTokenResolve({}, '', tokenFile)).toBe('file-tok')

      expect(() => anydbDeployTokenResolve({})).toThrow('ANYDB_API_TOKEN')
      expect(() => anydbDeployTokenResolve({ ANYDB_API_TOKEN: '   ' })).toThrow(
        'ANYDB_API_TOKEN'
      )
      expect(() =>
        anydbDeployTokenResolve({ ANYDB_API_TOKEN_FILE: badFile })
      ).toThrow('expected 0600')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('anydbWorkerDeploy enforces non-empty bearer token and never falls back to anonymous POST', async () => {
    const chunk_map = new Map([['index.js', new TextEncoder().encode('ok')]]),
      manifest = {
        schema_ver: 1,
        tenant_id: 1,
        name: 'ops',
        entry: 'index.js',
        chunk_li: [
          { path: 'index.js', kind: 'esm', size: 2, crc32: '00000000' }
        ],
        binding_li: [],
        bucket_li: [],
        cron_li: [],
        etag: ''
      }

    for (const bad_token of [undefined, '', '   ']) {
      let called = false
      await expect(
        anydbWorkerDeploy({
          endpoint: 'https://deploy.example.test',
          token: bad_token,
          manifest,
          chunk_map,
          fetchImpl: async () => {
            called = true
            return new Response('{}')
          }
        })
      ).rejects.toThrow('anonymous deploy is disabled')
      expect(called).toBe(false)
    }

    let seen_auth = '',
      seen_url = ''
    const out = await anydbWorkerDeploy({
      endpoint: 'https://deploy.example.test/',
      token: '  valid-tok  ',
      manifest,
      chunk_map,
      fetchImpl: async (url, init) => {
        seen_url = url
        seen_auth = init.headers.authorization
        return new Response(JSON.stringify({ ok: true, etag: 'abc' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      }
    })
    expect(seen_url).toBe('https://deploy.example.test/api/v1/worker/deploy')
    expect(seen_auth).toBe('Bearer valid-tok')
    expect(out.etag).toBe('abc')
  })

  test('cf/deploy.js --target anydb fails closed before bundling when API token is absent', () => {
    const env_base = { PATH: process.env.PATH || '' },
      no_tok = Bun.spawnSync(
        [
          process.execPath,
          'cf/deploy.js',
          'ops',
          '--target',
          'anydb',
          '--anydb-url',
          'http://127.0.0.1:9100'
        ],
        { cwd: OPS_ROOT, env: env_base }
      )
    expect(no_tok.exitCode).not.toBe(0)
    expect(no_tok.stderr.toString()).toContain('ANYDB_API_TOKEN')
  })

  test('sshHostBracket brackets IPv6 addresses for scp/rsync without double-bracketing', () => {
    expect(sshHostBracket('198.51.100.1')).toBe('198.51.100.1')
    expect(sshHostBracket('2001:db8::1')).toBe('[2001:db8::1]')
    expect(sshHostBracket('[2001:db8::1]')).toBe('[2001:db8::1]')
  })
})
