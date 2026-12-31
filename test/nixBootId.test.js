import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { bootGuard, resetBoot, waitCheck } from '../nix/setup/lib/bootId.js'

const debian = (id, report) => resetBoot(id, report, 'debian'),
  OLD = '22dce000-4321-4ffe-bbbf-f3d4d9650001',
  NEW = '22dce000-4321-4ffe-bbbf-f3d4d9650002'

test('a Debian reset requires a new, well-formed boot identity in the OS report', () => {
  expect(debian(OLD, 'debian\n' + OLD)).toBe('')
  expect(debian(OLD, 'nixos\n' + NEW)).toBe('')
  expect(debian(OLD, 'debian\n' + NEW + '\nextra')).toBe('')
  expect(debian(OLD, 'debian\n' + NEW + '\n')).toBe(NEW)
  for (const bad of ['', 'x', OLD + '"', OLD + '\ntrue']) {
    expect(() => debian(bad, 'debian\n' + NEW)).toThrow()
    expect(() => bootGuard(bad)).toThrow()
  }
  expect(() => debian(OLD, 'debian\nbad')).toThrow()
})

test('rejects a changed pre-flash boot and invalid timeouts before reset', () => {
  const run = (id, code = 0) =>
    spawnSync(
      'bash',
      [
        '-c',
        `
cat() { [[ "$1" == /proc/sys/kernel/random/boot_id ]] || exit 1; echo "${id}"; return ${code}; }
${bootGuard(NEW)}
echo ok
`
      ],
      { encoding: 'utf8' }
    )
  expect(run(NEW, 1).status).toBe(1)
  expect(resetBoot(OLD, 'nixos\n' + NEW, 'nixos')).toBe(NEW)
  expect(run(OLD).status).toBe(1)
  expect(run(OLD).stdout).toBe('')
  expect(run(NEW).stdout).toBe('ok\n')
  for (const wait of [0, -1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER]) {
    expect(() => waitCheck(wait)).toThrow()
  }
  expect(() => waitCheck(720)).not.toThrow()
})
