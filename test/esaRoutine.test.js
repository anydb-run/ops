import { expect, test } from 'bun:test'
import sha256Hex from 'lib/crypto/sha256Hex.js'
import build from '../tool/lib/esa/build.js'
import routine from '../tool/lib/esa/routine.js'

const DOMAIN = 'example.org',
  NAME = 'redirect-example-org',
  CODE = await build('apexRedirect.js', DOMAIN)

test('redirect drops the HTTP host and port and preserves path and query', async () => {
  const { default: edge } = await import(
      'data:text/javascript;base64,' + btoa(CODE)
    ),
    suffix = '//foo.invalid/%2F?term=a%20b&term=2',
    res = await edge.fetch(new Request('http://sub.example.org:8080' + suffix))
  expect(res.status).toBe(301)
  expect(res.headers.get('location')).toBe('https://example.org' + suffix)
})

test('compiled redirect handles multi-label sites and preserves the serialized path', async () => {
  const domain = 'example.com.cn',
    code = await build('apexRedirect.js', domain),
    { default: edge } = await import(
      'data:text/javascript;base64,' + btoa(code)
    )
  for (const suffix of [
    '/',
    '/%2F/a:b?x=@:443&x=2',
    '//foo.invalid/?a=1&b=2'
  ]) {
    const result = await edge.fetch(
      new Request('https://api.us.example.com.cn' + suffix)
    )
    expect(result.status).toBe(301)
    expect(result.headers.get('location')).toBe('https://' + domain + suffix)
  }
})

test('paid plans and inactive previews never enable or publish anything', async () => {
  for (const [status, plan, apply] of [
    ['Running', 'er_paymode', true],
    ['NotOpened', '', false]
  ]) {
    const action_li = [],
      call = (action) => {
        action_li.push(action)
        return { Status: status, PlanName: plan }
      }
    await expect(routine(call, DOMAIN, apply)).rejects.toThrow('free edge plan')
    expect(action_li).toEqual(['GetErService'])
  }
})

test('reuses a committed version after interruption and skips a second rollout', async () => {
  let active = 'previous',
    opened = false,
    published = 0
  const tag = 'ops-' + (await sha256Hex(CODE)).slice(0, 24),
    call = (action, param_li) => {
      switch (action) {
        case 'GetErService':
          return opened
            ? { Status: 'Running', PlanName: 'er_freemode' }
            : { Status: 'NotOpened' }
        case 'OpenErService':
          opened = true
          return
        case 'ListUserRoutines':
          return { Routines: [{ RoutineName: NAME }], TotalCount: 1 }
        case 'GetRoutine':
          return {
            Description: 'Managed apex redirect',
            Envs: [
              {
                Env: 'production',
                CodeVersion: active,
                CanaryCodeVersion: active,
                CodeDeploy: { CodeVersions: [{ CodeVersion: active }] }
              }
            ]
          }
        case 'ListRoutineCodeVersions':
          return {
            TotalCount: 2,
            CodeVersions: [
              {
                CodeVersion: 'previous',
                CodeDescription: 'old',
                Status: 'Available'
              },
              {
                CodeVersion: 'current',
                CodeDescription: tag,
                Status: 'Available'
              }
            ]
          }
        case 'PublishRoutineCodeVersion':
          ++published
          active = new Map(param_li).get('CodeVersion')
          return
        default:
          throw new Error(action)
      }
    }
  expect(await routine(call, DOMAIN, true)).toBe(NAME)
  expect(active).toBe('current')
  expect(await routine(call, DOMAIN, true)).toBe(NAME)
  expect(published).toBe(1)
})
