-- reconcile_ts: 0 = no reconcile scheduled. Comparisons must test `> 0` first,
-- because 0 would otherwise satisfy "due before now" every minute.
CREATE TABLE IF NOT EXISTS cert.cdn (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  domain_id BIGINT NOT NULL REFERENCES cert.domain (id),
  reconcile_ts INTEGER NOT NULL DEFAULT 0,
  account_id BIGINT NOT NULL REFERENCES cert.account (id),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE (domain_id, account_id)
);

-- Repeatable migration for databases created while these columns were nullable.
UPDATE cert.cdn SET reconcile_ts=0 WHERE reconcile_ts IS NULL;
ALTER TABLE cert.cdn ALTER COLUMN reconcile_ts SET DEFAULT 0;
ALTER TABLE cert.cdn ALTER COLUMN reconcile_ts SET NOT NULL;
DROP INDEX IF EXISTS cert.cdn_reconcile;
CREATE INDEX IF NOT EXISTS cdn_reconcile_due ON cert.cdn (reconcile_ts) WHERE reconcile_ts > 0;

-- A new generation always gets a new identity, even within the same minute.
-- state: 1 upload the certificate, 2 clean superseded certificates.
CREATE TABLE IF NOT EXISTS cert.cdn_job (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  cdn_id BIGINT NOT NULL UNIQUE REFERENCES cert.cdn (id),
  next_ts INTEGER NOT NULL DEFAULT 0,
  state SMALLINT NOT NULL DEFAULT 1 CHECK (state IN (1, 2))
);
CREATE INDEX IF NOT EXISTS cdn_due ON cert.cdn_job (next_ts, id);

CREATE OR REPLACE FUNCTION cert.cert_cdn_enqueue() RETURNS trigger AS $$
BEGIN
  -- A new generation starts with a clean retry record.
  DELETE FROM cert.task_retry WHERE task_type_id=(SELECT id FROM cert.task_type WHERE name='cdn_sync')
    AND subject_id IN (SELECT id FROM cert.cdn WHERE domain_id=NEW.domain_id AND active);
  UPDATE cert.cdn SET reconcile_ts=0 WHERE domain_id=NEW.domain_id AND reconcile_ts > 0;
  INSERT INTO cert.cdn_job (cdn_id)
  SELECT b.id FROM cert.cdn b WHERE b.domain_id=NEW.domain_id AND b.active
  ON CONFLICT (cdn_id) DO UPDATE SET id = DEFAULT, state = 1, next_ts = 0;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER trg_cert_cdn_enqueue
AFTER INSERT OR UPDATE OF crt, key ON cert.cert
FOR EACH ROW EXECUTE FUNCTION cert.cert_cdn_enqueue();

CREATE OR REPLACE FUNCTION cert.cdn_bind_enqueue() RETURNS trigger AS $$
BEGIN
  DELETE FROM cert.task_retry WHERE task_type_id=(SELECT id FROM cert.task_type WHERE name='cdn_sync')
    AND subject_id=NEW.id;
  IF NOT NEW.active THEN
    DELETE FROM cert.cdn_job WHERE cdn_id = NEW.id;
  ELSIF EXISTS (SELECT FROM cert.cert WHERE domain_id=NEW.domain_id) THEN
    INSERT INTO cert.cdn_job (cdn_id) VALUES (NEW.id)
    ON CONFLICT (cdn_id) DO UPDATE SET id = DEFAULT, state = 1, next_ts = 0;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER trg_cdn_bind_enqueue
AFTER INSERT OR UPDATE OF active ON cert.cdn
FOR EACH ROW EXECUTE FUNCTION cert.cdn_bind_enqueue();

-- The previous certificate may expire weeks after its replacement.
CREATE OR REPLACE FUNCTION cert.esa_enqueue() RETURNS void LANGUAGE sql AS $$
  INSERT INTO cert.cdn_job(cdn_id,state)
    SELECT b.id,2 FROM cert.cdn b
    JOIN cert.account a ON a.id=b.account_id
    JOIN cert.service s ON s.id=a.service_id
    JOIN cert.cloud c ON c.id=s.cloud_id
    JOIN cert.cert x ON x.domain_id=b.domain_id
    WHERE b.active AND b.reconcile_ts=0 AND c.name='aliyun' AND s.name='esa'
    ORDER BY b.id FOR UPDATE OF b
    ON CONFLICT (cdn_id) DO NOTHING;
$$;

-- Managed edge hosts do not have ACME orders. Only opaque scope and provider IDs
-- cross the database boundary. Claiming also leases a pending deletion receipt.
CREATE TABLE IF NOT EXISTS cert.edge_cleanup (
  scope TEXT PRIMARY KEY,
  next_ts INTEGER NOT NULL DEFAULT 0,
  tracked JSONB NOT NULL DEFAULT '[]',
  pending JSONB
);

CREATE OR REPLACE FUNCTION cert.edge_claim(p_min integer,p_scopes jsonb)
RETURNS TABLE(target text,owned jsonb,receipt jsonb) LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO cert.edge_cleanup(scope)
    SELECT value FROM jsonb_array_elements_text(p_scopes) ORDER BY value
    ON CONFLICT DO NOTHING;
  RETURN QUERY
    WITH due AS (
      SELECT scope FROM cert.edge_cleanup
      WHERE p_scopes ? scope AND next_ts<=p_min
      ORDER BY next_ts,scope LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    UPDATE cert.edge_cleanup e SET next_ts=p_min+15
      FROM due WHERE e.scope=due.scope RETURNING e.scope,e.tracked,e.pending;
END $$;
