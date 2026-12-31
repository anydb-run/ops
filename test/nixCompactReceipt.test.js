import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { COMPACT_SH } from '../nix/setup/lib/compact.js'

const FIRST = '1'.repeat(32),
  NEXT = '2'.repeat(32),
  check = (before, after, result) => {
    const dir = mkdtempSync(join(tmpdir(), 'ops-receipt-')),
      script = COMPACT_SH.replace(
        'marker=/var/lib/disk-compact.done',
        'marker=./done'
      )
    try {
      expect(script).toContain('marker=./done')
      return spawnSync(
        'bash',
        [
          '-c',
          `
if [[ "$1" != missing ]]; then echo "$1" >done; fi
after=$2
outcome=$3
systemctl() {
  if [[ "$1" == start ]]; then
    if [[ "$outcome" == failed ]]; then return 9; fi
    if [[ "$after" != skipped ]]; then echo "$after" >done; fi
  else
    echo "$outcome"
  fi
}
${script}
`,
          'case',
          before,
          after,
          result
        ],
        { cwd: dir, encoding: 'utf8' }
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

test('requires a fresh completion ID even with a successful service result', () => {
  for (const old of ['missing', '', FIRST]) {
    const res = check(old, NEXT, 'success')
    expect(res.status).toBe(0)
    expect(res.stdout.trim()).toBe('compact_invocation=' + NEXT)
    expect(check(old, 'skipped', 'success').status).not.toBe(0)
  }
  for (const id of ['', 'invalid', FIRST, NEXT + 'f'])
    expect(check(FIRST, id, 'success').status).not.toBe(0)
  expect(check(FIRST, NEXT, 'failed').status).toBe(9)
  expect(check(FIRST, NEXT, 'exit-code').status).not.toBe(0)
})
