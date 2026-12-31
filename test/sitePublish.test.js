import { expect, spyOn, test } from 'bun:test'
import tunnel from 'lib/db/pgTunnel.js'
import script from './sitePublish.js.fixture' with { type: 'text' }

test('dry run matches publish and a failed build drains connections before disposal', () => {
  // Keep module mocks out of other tests in this process.
  const { exitCode, stderr } = Bun.spawnSync(
    [process.execPath, '--no-env-file', '-e', script],
    { cwd: import.meta.dirname + '/..' }
  )
  expect(exitCode, stderr.toString()).toBe(0)
})

test('a failed tunnel releases its child and process exit handler', async () => {
  const count = process.listenerCount('exit'),
    child = {
      exitCode: 1,
      stderr: new Response('connection refused').body,
      unref: () => {}
    }
  using spawn = spyOn(Bun, 'spawn').mockReturnValue(child)
  using unref = spyOn(child, 'unref')
  await expect(tunnel('ssh.test', 'db.test', 5432)).rejects.toThrow(
    'connection refused'
  )
  expect(spawn).toHaveBeenCalledTimes(1)
  expect(unref).toHaveBeenCalledTimes(1)
  expect(process.listenerCount('exit')).toBe(count)
})
