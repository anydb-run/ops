import { expect, test } from 'bun:test'
import { PGlite } from '@electric-sql/pglite'

const ddl = async () =>
  (await Bun.file('cf/ops/src/cert/pg.sql').text()) +
  (await Bun.file('cf/ops/src/cert/cdn/pg.sql').text())

// pg.sql is the only initialisation path, so re-running it must upgrade a
// database created while these columns were still nullable.
test('re-running pg.sql upgrades reconcile_ts and keeps the foreign keys', async () => {
  const db = new PGlite()
  try {
    await db.exec(await ddl())
    await db.exec(`
      ALTER TABLE cert.cdn ALTER COLUMN reconcile_ts DROP NOT NULL;
      ALTER TABLE cert.cdn ALTER COLUMN reconcile_ts DROP DEFAULT;
      DROP INDEX cert.cdn_reconcile_due;
      CREATE INDEX cdn_reconcile ON cert.cdn (reconcile_ts) WHERE reconcile_ts IS NOT NULL;
      INSERT INTO cert.cloud(name) VALUES ('huawei');
      INSERT INTO cert.service(cloud_id,name) VALUES (1,'dns');
      INSERT INTO cert.user(name) VALUES ('old@test');
      INSERT INTO cert.account(service_id,user_id) VALUES (1,1);
      INSERT INTO cert.domain(domain,account_id) VALUES ('old.test',1);
      INSERT INTO cert.cdn(domain_id,account_id,reconcile_ts) VALUES (1,1,NULL);
    `)
    await db.exec(await ddl())
    const { rows } = await db.query(
      "SELECT is_nullable, column_default FROM information_schema.columns WHERE table_schema='cert' AND table_name='cdn' AND column_name='reconcile_ts'"
    )
    expect(rows[0].is_nullable).toBe('NO')
    expect(String(rows[0].column_default)).toBe('0')
    expect((await db.query('SELECT reconcile_ts FROM cert.cdn')).rows).toEqual([
      { reconcile_ts: 0 }
    ])
    const { rows: index_li } = await db.query(
      "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname='cert' AND indexname IN ('cdn_reconcile','cdn_reconcile_due')"
    )
    expect(index_li.map((row) => row.indexname)).toEqual(['cdn_reconcile_due'])
    expect(index_li[0].indexdef).toContain('reconcile_ts > 0')

    // Foreign keys are declared and enforced, without cascading deletes.
    const { rows: fk_li } = await db.query(
      "SELECT count(*)::int AS n FROM information_schema.table_constraints WHERE table_schema='cert' AND constraint_type='FOREIGN KEY'"
    )
    expect(fk_li[0].n).toBeGreaterThan(10)
    await expect(
      db.query('INSERT INTO cert.cdn(domain_id,account_id) VALUES (999,1)')
    ).rejects.toThrow()
    await expect(
      db.query('DELETE FROM cert.domain WHERE id=1')
    ).rejects.toThrow()
  } finally {
    await db.close()
  }
})
