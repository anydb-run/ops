import { expect, test } from 'bun:test'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import scan from '../tool/worker/scan.js'

const project = join(import.meta.dirname, '..'),
  worker = 'cf/db/sample',
  check = (entries) =>
    scan(
      worker,
      new Map(entries.map(([name, text]) => [worker + '/src/' + name, text]))
    ),
  names = (entries) =>
    check(entries)
      .map(([, , name]) => name)
      .sort()

test('follows aliased imports, shorthand properties, callbacks, scope and dynamic imports', () => {
  expect(
    names([
      [
        'index.js',
        `
      import {run as fetch} from './a.js'
      import './side.js'
      const scheduled = async () => {
        const { tick: next } = await import('./b.js')
        await next()
        await (await import('./b.js')).default()
      }
      export default { fetch, scheduled }
    `
      ],
      [
        'a.js',
        `
      const shadow=()=>1, bound=()=>1
      export function run(shadow) {return shadow.map(bound)}
      export const unused=()=>1
    `
      ],
      ['b.js', 'export default ()=>1; export const tick=()=>2, extra=()=>3'],
      ['side.js', 'function setup(){} setup()'],
      ['orphan.js', 'export default ()=>1']
    ])
  ).toEqual(['default', 'extra', 'shadow', 'unused'])
})

test('a dead JS cycle cannot keep a SQL cycle alive, comments and strings do not count', () => {
  const result = check([
    [
      'index.js',
      `const loop=()=>back()
function back(){loop();sql("select app.lost()")}
// sql("select app.unused()")
export default ()=>sql("select app.live(), 'app.unused()'")`
    ],
    [
      'pg.sql',
      `CREATE FUNCTION app.live() RETURNS int AS $body$
    BEGIN /* app.unused() */ RETURN app.helper(); END $body$ LANGUAGE plpgsql;
CREATE FUNCTION app.lost() RETURNS int AS $$ SELECT app.other() $$ LANGUAGE sql;
CREATE FUNCTION app.other() RETURNS int AS $$ SELECT app.lost() $$ LANGUAGE sql;
-- app.unused()
CREATE FUNCTION app.unused() RETURNS int AS $$ SELECT 1 $$ LANGUAGE sql;`
    ],
    [
      'sub/pg.sql',
      `CREATE OR REPLACE FUNCTION app.helper() RETURNS int LANGUAGE sql AS 'SELECT 1';`
    ]
  ])
  expect(result.map((row) => row.slice(1))).toEqual([
    [1, 'loop'],
    [2, 'back'],
    [3, 'app.lost'],
    [4, 'app.other'],
    [6, 'app.unused']
  ])
})

test('recognizes triggers, quoted schemas, template queries and cross-file dependencies', () => {
  expect(
    names([
      ['index.js', 'export default (n)=>sql(`SELECT api.fn(${n})`)'],
      [
        'pg.sql',
        `
      CREATE TRIGGER t AFTER UPDATE ON tab EXECUTE FUNCTION "A"."event"();
      CREATE FUNCTION "A"."event"() RETURNS trigger AS $$ BEGIN PERFORM api.touch(); RETURN NEW; END $$ LANGUAGE plpgsql;
      CREATE FUNCTION api.touch() RETURNS int AS $$ SELECT 1 $$ LANGUAGE sql;
      CREATE FUNCTION api.fn(i integer) RETURNS int AS $$ SELECT i $$ LANGUAGE sql;
      CREATE FUNCTION another.fn(i integer) RETURNS int AS $$ SELECT i $$ LANGUAGE sql;`
      ]
    ])
  ).toEqual(['another.fn'])
})

test('reads the index, isolates workers and rejects the commit with file and line', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'ops-worker-hook-')),
    env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
    ),
    run = (...args) =>
      Bun.spawnSync(args, { cwd, env, stderr: 'pipe', stdout: 'pipe' }),
    git = (...args) => {
      const result = run('git', ...args)
      expect(result.stderr.toString()).not.toContain('fatal:')
      expect(result.exitCode).toBe(0)
    },
    script = join(project, 'tool/worker/unused.js'),
    main = worker + '/src/index.js',
    live = 'export default () => 1\n',
    dead = live + 'const forgotten = () => 2\n'
  try {
    git('init', '-q')
    for (const dir of [worker + '/src', 'cf/other/src', '.githooks', 'tool'])
      mkdirSync(join(cwd, dir), { recursive: true })
    copyFileSync(
      join(project, '.githooks/pre-commit'),
      join(cwd, '.githooks/pre-commit')
    )
    symlinkSync(join(project, 'tool/worker'), join(cwd, 'tool/worker'))
    writeFileSync(join(cwd, main), live)
    writeFileSync(join(cwd, 'cf/other/src/index.js'), dead)
    git('add', 'cf')
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.org',
      '-c',
      'core.hooksPath=.git/hooks',
      'commit',
      '--no-gpg-sign',
      '-qm',
      'fixture'
    )
    expect(run(script).exitCode).toBe(0)
    expect(run(script, '--all').exitCode).toBe(1)
    writeFileSync(join(cwd, main), dead)
    git('add', main)
    writeFileSync(join(cwd, main), live)
    const result = run(script)
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain(
      main + ':2  未使用的函数 forgotten'
    )
    expect(result.stderr.toString()).not.toContain('cf/other')
    const hook = run(
      'git',
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.org',
      '-c',
      'core.hooksPath=.githooks',
      'commit',
      '--no-gpg-sign',
      '-qm',
      'blocked'
    )
    expect(hook.exitCode).toBe(1)
    expect(hook.stderr.toString()).toContain('forgotten')
    writeFileSync(join(cwd, main), live + '// staged change\n')
    git('add', main)
    writeFileSync(join(cwd, main), dead)
    expect(run(script).exitCode).toBe(0)
    git('restore', '--staged', main)
    writeFileSync(
      join(cwd, worker + '/src/pg.sql'),
      'CREATE FUNCTION app.stale() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;'
    )
    git('add', worker + '/src/pg.sql')
    const sql = run(script)
    expect(sql.exitCode).toBe(1)
    expect(sql.stderr.toString()).toContain('pg.sql:1  未使用的函数 app.stale')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}, 20000)

test('distinguishes SQL overloads and skips unused query constants', () => {
  const result = check([
    [
      'index.js',
      `const unused='SELECT app.old()'
      const query='SELECT app.read(coalesce($1, $2))'
      export default ()=>sql(query)
      export const notAnEntry=()=>0`
    ],
    [
      'pg.sql',
      `CREATE FUNCTION app.read() RETURNS int AS $$SELECT 1$$ LANGUAGE sql;
CREATE FUNCTION app.read(i int, n int DEFAULT 0) RETURNS int AS $$SELECT i+n$$ LANGUAGE sql;
CREATE FUNCTION app.old() RETURNS int AS $$SELECT 0$$ LANGUAGE sql;`
    ]
  ])
  expect(result.map((row) => row.slice(1))).toEqual([
    [4, 'notAnEntry'],
    [1, 'app.read'],
    [3, 'app.old']
  ])
})

test('JS and SQL used only by tests are unreachable from the worker', () => {
  const result = scan(
    worker,
    new Map([
      [worker + '/src/index.js', 'export default ()=>1'],
      [worker + '/src/helper.js', 'export const usedByTests=()=>2'],
      [
        worker + '/src/fixture.test.js',
        "import {usedByTests} from './helper.js'; usedByTests(); db.query('SELECT app.stale()')"
      ],
      [worker + '/test/mock.js', 'export const fixture=()=>1'],
      [
        worker + '/test/mock.sql',
        'CREATE FUNCTION app.mock() RETURNS int AS $$ SELECT 0 $$ LANGUAGE sql;'
      ],
      [
        worker + '/src/pg.sql',
        'CREATE FUNCTION app.stale() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;'
      ],
      [
        'test/worker.test.js',
        "import {usedByTests} from '../cf/db/sample/src/helper.js'; usedByTests(); db.query('SELECT app.stale()')"
      ]
    ])
  )
  expect(result.map((row) => row[2])).toEqual(['usedByTests', 'app.stale'])
})
