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
CREATE INDEX IF NOT EXISTS cdn_account ON cert.cdn(account_id);
DROP INDEX IF EXISTS cert.cdn_reconcile;
CREATE INDEX IF NOT EXISTS cdn_reconcile_due ON cert.cdn (reconcile_ts) WHERE reconcile_ts > 0;

-- A new generation always gets a new identity, even within the same minute.
CREATE TABLE IF NOT EXISTS cert.cdn_job (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  cdn_id BIGINT NOT NULL UNIQUE REFERENCES cert.cdn (id),
  next_ts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS cdn_due ON cert.cdn_job (next_ts, id);

CREATE OR REPLACE FUNCTION cert.cert_cdn_enqueue() RETURNS trigger AS $$
BEGIN
  IF TG_OP='UPDATE' AND (OLD.crt,OLD.key) IS NOT DISTINCT FROM (NEW.crt,NEW.key)
    THEN RETURN NEW; END IF;
  -- Bindings precede jobs and retry rows in every writer.
  PERFORM id FROM cert.cdn WHERE domain_id=NEW.domain_id AND active ORDER BY id FOR UPDATE;
  DELETE FROM cert.task_retry WHERE task_type_id=(SELECT id FROM cert.task_type WHERE name='cdn_sync')
    AND subject_id IN (SELECT id FROM cert.cdn WHERE domain_id=NEW.domain_id AND active);
  UPDATE cert.cdn SET reconcile_ts=0 WHERE domain_id=NEW.domain_id AND active AND reconcile_ts > 0;
  INSERT INTO cert.cdn_job (cdn_id)
  SELECT b.id FROM cert.cdn b WHERE b.domain_id=NEW.domain_id AND b.active
  ON CONFLICT (cdn_id) DO UPDATE SET id = DEFAULT, next_ts = 0;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER trg_cert_cdn_enqueue
AFTER INSERT OR UPDATE OF crt, key ON cert.cert
FOR EACH ROW EXECUTE FUNCTION cert.cert_cdn_enqueue();

CREATE OR REPLACE FUNCTION cert.cdn_bind_enqueue() RETURNS trigger AS $$
BEGIN
  IF TG_OP='UPDATE' AND OLD.active=NEW.active THEN RETURN NEW; END IF;
  DELETE FROM cert.task_retry WHERE task_type_id=(SELECT id FROM cert.task_type WHERE name='cdn_sync')
    AND subject_id=NEW.id;
  IF NOT NEW.active THEN
    DELETE FROM cert.cdn_job WHERE cdn_id = NEW.id;
  ELSIF EXISTS (SELECT FROM cert.cert WHERE domain_id=NEW.domain_id) THEN
    INSERT INTO cert.cdn_job (cdn_id) VALUES (NEW.id)
    ON CONFLICT (cdn_id) DO UPDATE SET id = DEFAULT, next_ts = 0;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER trg_cdn_bind_enqueue
AFTER INSERT OR UPDATE OF active ON cert.cdn
FOR EACH ROW EXECUTE FUNCTION cert.cdn_bind_enqueue();

-- Results contain only [job ID, error code]. Lock bindings
-- before jobs, matching the enqueue path. A replaced job has a different ID.
CREATE OR REPLACE FUNCTION cert.cdn_finish(p_min integer,p_lease integer,p_result jsonb)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  item record;
  prior integer;
BEGIN
  FOR item IN
    SELECT j.id,j.cdn_id,(c->>1)::integer AS err
    FROM cert.cdn b
    JOIN cert.cdn_job j ON j.cdn_id=b.id
    JOIN jsonb_array_elements(p_result) c ON j.id=(c->>0)::bigint
    WHERE j.next_ts=p_lease
    ORDER BY b.id FOR UPDATE OF b,j
  LOOP
    IF item.err<>0 THEN
      prior := cert.task_fail('cdn_sync',item.cdn_id,item.err)-1;
      IF NOT cert.exhausted(prior) THEN
        UPDATE cert.cdn_job SET next_ts=cert.retry_at(p_min,prior) WHERE id=item.id;
        CONTINUE;
      END IF;
      UPDATE cert.cdn SET reconcile_ts=cert.retry_at(p_min,prior) WHERE id=item.cdn_id;
    END IF;
    DELETE FROM cert.cdn_job WHERE id=item.id;
    PERFORM cert.task_clear('cdn_sync',item.cdn_id);
  END LOOP;
END $$;
