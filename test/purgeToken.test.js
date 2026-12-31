import { test, expect } from 'bun:test'
import cacheToken from 'lib/cloud/cloudflare/cacheToken.js'

const policy = {
    effect: 'allow',
    permission_groups: [{ name: 'Cache Purge' }],
    resources: { 'com.cloudflare.api.account.zone.zone': '*' }
  },
  saved = {
    id: 'valid',
    status: 'active',
    name: 'my-purge',
    policies: [policy]
  },
  verify = async (identity, record = saved) => {
    const original = globalThis.fetch
    try {
      globalThis.fetch = async (url, { method, headers }) => {
        expect(method).toBe('GET')
        const path = new URL(url).pathname
        if (path.endsWith('/verify')) {
          expect(headers.Authorization).toBe('Bearer local')
          return Response.json({ success: true, result: identity })
        }
        expect(headers.Authorization).toBeUndefined()
        return Response.json({
          success: true,
          result: path.endsWith('/tokens') ? [record] : record
        })
      }
      await cacheToken(
        ['admin', 'test'],
        'account',
        'zone',
        'my-purge',
        'local',
        () => {
          throw Error('unexpected write')
        }
      )
    } finally {
      globalThis.fetch = original
    }
  }

test('the local purge token must identify the same active, permanent, zone-scoped grant', async () => {
  await verify(saved)
  await expect(verify({ ...saved, id: 'replaced' })).rejects.toThrow()
  await expect(verify({ ...saved, status: 'disabled' })).rejects.toThrow()
  await expect(
    verify(saved, { ...saved, expires_on: '2030-01-01' })
  ).rejects.toThrow()
  await expect(
    verify(saved, {
      ...saved,
      policies: [{ ...policy, resources: { '*': '*' } }]
    })
  ).rejects.toThrow()
})

test('deployment cannot create an absent token and rejects a mismatched grant name', async () => {
  await expect(
    cacheToken(['admin', 'test'], 'account', 'zone', 'my-purge', null)
  ).rejects.toThrow('Missing purge token')
  await expect(
    verify(saved, { ...saved, name: 'another-zone' })
  ).rejects.toThrow()
})

test('provisioning checks identity before saving and only rolls back its own token', async () => {
  const original = globalThis.fetch,
    call_li = [],
    provision = (save) =>
      cacheToken(['admin', 'test'], 'account', 'zone', 'my-purge', null, save)
  let identity = 'other'
  try {
    globalThis.fetch = async (url, { method, body }) => {
      const path = new URL(url).pathname
      call_li.push([method, path.split('/').at(-1)])
      const ok = (result) => Response.json({ success: true, result })
      if (method === 'DELETE') return ok(null)
      if (method === 'POST') {
        expect(JSON.parse(body).expires_on).toBeUndefined()
        return ok({ id: 'valid', value: 'local' })
      }
      if (path.endsWith('/verify'))
        return ok({ id: identity, status: 'active' })
      if (path.endsWith('/tokens')) return ok([])
      if (path.endsWith('/permission_groups'))
        return ok([
          {
            name: 'Cache Purge',
            scopes: ['com.cloudflare.api.account.zone'],
            id: 'group'
          }
        ])
      return ok(saved)
    }
    const start_li = [
        ['GET', 'tokens'],
        ['GET', 'permission_groups'],
        ['POST', 'tokens'],
        ['GET', 'verify']
      ],
      writeFail = async () => {
        throw Error('write failed')
      }
    await expect(provision(writeFail)).rejects.toThrow(
      'Unexpected token identity'
    )
    expect(call_li.splice(0)).toEqual([...start_li, ['DELETE', 'valid']])
    identity = 'valid'
    await expect(provision(writeFail)).rejects.toThrow('write failed')
    expect(call_li.splice(0)).toEqual([
      ...start_li,
      ['GET', 'valid'],
      ['DELETE', 'valid']
    ])
    const saved_li = []
    await provision((value) => saved_li.push(value))
    expect(saved_li).toEqual(['local'])
    expect(call_li).toEqual([...start_li, ['GET', 'valid']])
  } finally {
    globalThis.fetch = original
  }
})
