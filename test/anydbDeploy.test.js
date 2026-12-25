import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import {
  anydbDeployTokenResolve,
  anydbWorkerDeploy
} from '../cf/_/lib/anydbDeploy.js'
import { sshHostBracket } from '../nix/lib/ssh.js'

const OPS_ROOT = join(import.meta.dirname, '..')

describe('RL10_07 anydb deploy auth and IPv6 scp/rsync bracketing', () => {
  test('anydbDeployTokenResolve aligns ANYDB_DEPLOY_TOKEN / ANYDB_ADMIN_TOKEN and fails closed', () => {
    expect(
      anydbDeployTokenResolve(
        {
          ANYDB_DEPLOY_TOKEN: ' dep-tok ',
          ANYDB_ADMIN_TOKEN: 'adm-tok'
        },
        ' cli-tok '
      )
    ).toBe('cli-tok')
    expect(
      anydbDeployTokenResolve({
        ANYDB_DEPLOY_TOKEN: 'dep-tok',
        ANYDB_ADMIN_TOKEN: 'adm-tok'
      })
    ).toBe('dep-tok')
    expect(anydbDeployTokenResolve({ ANYDB_ADMIN_TOKEN: 'adm-tok' })).toBe(
      'adm-tok'
    )

    expect(() => anydbDeployTokenResolve({})).toThrow(
      'ANYDB_DEPLOY_TOKEN or ANYDB_ADMIN_TOKEN'
    )
    expect(() =>
      anydbDeployTokenResolve({
        ANYDB_DEPLOY_TOKEN: '   ',
        ANYDB_ADMIN_TOKEN: ''
      })
    ).toThrow('ANYDB_DEPLOY_TOKEN or ANYDB_ADMIN_TOKEN')
    expect(() =>
      anydbDeployTokenResolve({ ANYDB_TOKEN: 'legacy-tok' })
    ).toThrow('ANYDB_TOKEN is not accepted by anydbd')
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

  test('cf/deploy.js --target anydb fails closed before bundling when token is absent or legacy ANYDB_TOKEN is used', () => {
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
    expect(no_tok.stderr.toString()).toContain(
      'ANYDB_DEPLOY_TOKEN or ANYDB_ADMIN_TOKEN'
    )

    const legacy_tok = Bun.spawnSync(
      [
        process.execPath,
        'cf/deploy.js',
        'ops',
        '--target',
        'anydb',
        '--anydb-url',
        'http://127.0.0.1:9100'
      ],
      { cwd: OPS_ROOT, env: { ...env_base, ANYDB_TOKEN: 'legacy' } }
    )
    expect(legacy_tok.exitCode).not.toBe(0)
    expect(legacy_tok.stderr.toString()).toContain(
      'ANYDB_TOKEN is not accepted by anydbd'
    )
  })

  test('sshHostBracket brackets IPv6 addresses for scp/rsync without double-bracketing', () => {
    expect(sshHostBracket('198.51.100.1')).toBe('198.51.100.1')
    expect(sshHostBracket('2001:db8::1')).toBe('[2001:db8::1]')
    expect(sshHostBracket('[2001:db8::1]')).toBe('[2001:db8::1]')
  })
})
