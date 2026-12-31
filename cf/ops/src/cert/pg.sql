CREATE SCHEMA IF NOT EXISTS cert;

-- Providers, their services, and the account owner. The database assigns the
-- identities; configuration only names them.
CREATE TABLE IF NOT EXISTS cert.cloud (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS cert.service (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  cloud_id INTEGER NOT NULL REFERENCES cert.cloud (id),
  name TEXT NOT NULL,
  UNIQUE (cloud_id, name)
);

-- An account owner. Usually an email; Aliyun RAM users carry `account/user`.
CREATE TABLE IF NOT EXISTS cert.user (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL UNIQUE
);

-- An account: one user's registration in one service. The vendor is reached
-- through service.cloud_id.
CREATE TABLE IF NOT EXISTS cert.account (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  service_id INTEGER NOT NULL REFERENCES cert.service (id),
  user_id BIGINT NOT NULL REFERENCES cert.user (id),
  UNIQUE (service_id, user_id)
);
CREATE INDEX IF NOT EXISTS account_user ON cert.account (user_id);

-- Stable task vocabulary for retry state.
CREATE TABLE IF NOT EXISTS cert.task_type (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL UNIQUE
);

-- One row per subject currently failing. Success, a new generation or
-- exhaustion deletes it; next_ts stays on the work item or its owner.
-- subject_id is polymorphic (the row named by task_type), so it has no FK.
CREATE TABLE IF NOT EXISTS cert.task_retry (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  task_type_id INTEGER NOT NULL REFERENCES cert.task_type (id),
  subject_id BIGINT NOT NULL,
  attempt SMALLINT NOT NULL DEFAULT 0,
  err INTEGER NOT NULL DEFAULT 0,
  UNIQUE (task_type_id, subject_id)
);

-- All *_ts columns store ts_minute (UTC Unix minutes, int4).
CREATE TABLE IF NOT EXISTS cert.domain (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  renew_ts INTEGER NOT NULL DEFAULT 0,
  domain TEXT NOT NULL UNIQUE,
  account_id BIGINT NOT NULL REFERENCES cert.account (id),
  active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE INDEX IF NOT EXISTS domain_account ON cert.domain(account_id);
CREATE INDEX IF NOT EXISTS domain_renew ON cert.domain (renew_ts, id) WHERE active;

-- Only the currently deployed ACME material lives here. Every certificate covers
-- the apex and the wildcard of its domain, so coverage needs no table.
CREATE TABLE IF NOT EXISTS cert.cert (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  domain_id BIGINT NOT NULL UNIQUE REFERENCES cert.domain (id),
  crt TEXT NOT NULL,
  key TEXT NOT NULL,
  expire_ts INTEGER NOT NULL,
  update_ts INTEGER NOT NULL CHECK (update_ts < expire_ts)
);

-- One ACME attempt per domain. next_ts also acts as a short processing lease.
-- state: 0 new order, 1 waiting for DNS, 2 polling the order, 3 finalizing, 9 backoff.
CREATE TABLE IF NOT EXISTS cert.cert_job (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  domain_id BIGINT NOT NULL UNIQUE REFERENCES cert.domain (id),
  expire_ts INTEGER NOT NULL,
  next_ts INTEGER NOT NULL,
  state SMALLINT NOT NULL CHECK (state IN (0, 1, 2, 3, 9))
);
CREATE INDEX IF NOT EXISTS cert_job_due ON cert.cert_job (next_ts, id);
CREATE INDEX IF NOT EXISTS cert_job_timeout ON cert.cert_job (expire_ts) WHERE state <> 9;

CREATE TABLE IF NOT EXISTS cert.acme_order (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  cert_job_id BIGINT NOT NULL UNIQUE REFERENCES cert.cert_job (id),
  order_url TEXT NOT NULL UNIQUE,
  finalize_url TEXT NOT NULL,
  pending_key TEXT
);

-- kind 1 = ACME DNS-01, 2 = SaaS hostname ownership. No permanent DNS records.
-- The cleanup obligation must outlive the order, including crashes and backoff.
CREATE TABLE IF NOT EXISTS cert.challenge_record_set (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  domain_id BIGINT NOT NULL REFERENCES cert.domain (id),
  lease_ts INTEGER NOT NULL DEFAULT 0,
  kind SMALLINT NOT NULL CHECK (kind IN (1, 2)),
  UNIQUE (domain_id, kind)
);

CREATE TABLE IF NOT EXISTS cert.challenge_value (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  record_set_id BIGINT NOT NULL REFERENCES cert.challenge_record_set (id),
  expire_ts INTEGER NOT NULL,
  owned BOOLEAN,
  value TEXT NOT NULL CHECK (length(value) BETWEEN 1 AND 255),
  UNIQUE (record_set_id, value)
);

-- A single mutation per DNS name, including the apex + wildcard pair.
CREATE TABLE IF NOT EXISTS cert.dns_job (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  record_set_id BIGINT NOT NULL UNIQUE REFERENCES cert.challenge_record_set (id),
  next_ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS dns_due ON cert.dns_job (next_ts, record_set_id);

CREATE TABLE IF NOT EXISTS cert.acme_authorization (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  acme_order_id BIGINT NOT NULL REFERENCES cert.acme_order (id),
  challenge_id BIGINT NOT NULL REFERENCES cert.challenge_value (id),
  url TEXT NOT NULL,
  UNIQUE (acme_order_id, url)
);
CREATE INDEX IF NOT EXISTS acme_authorization_challenge ON cert.acme_authorization (challenge_id);

-- Scheduling and maintenance live here so the Worker makes one call per step.
CREATE OR REPLACE FUNCTION cert.account_get(p_cloud text, p_service text, p_account text)
RETURNS bigint AS $$
DECLARE
  v_cloud integer;
  v_service integer;
  v_user bigint;
  v_id bigint;
BEGIN
  INSERT INTO cert.cloud(name) VALUES (p_cloud) ON CONFLICT DO NOTHING;
  SELECT id INTO v_cloud FROM cert.cloud WHERE name=p_cloud;
  INSERT INTO cert.service(cloud_id,name) VALUES (v_cloud,p_service) ON CONFLICT DO NOTHING;
  SELECT id INTO v_service FROM cert.service WHERE cloud_id=v_cloud AND name=p_service;
  INSERT INTO cert.user(name) VALUES (p_account) ON CONFLICT DO NOTHING;
  SELECT id INTO v_user FROM cert.user WHERE name=p_account;
  INSERT INTO cert.account(service_id,user_id) VALUES (v_service,v_user) ON CONFLICT DO NOTHING;
  SELECT id INTO v_id FROM cert.account WHERE service_id=v_service AND user_id=v_user;
  RETURN v_id;
END $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION cert.task_type_get(p_name text)
RETURNS integer AS $$
DECLARE
  v_id integer;
BEGIN
  SELECT id INTO v_id FROM cert.task_type WHERE name=p_name;
  IF FOUND THEN RETURN v_id; END IF;
  INSERT INTO cert.task_type(name) VALUES (p_name) ON CONFLICT DO NOTHING;
  SELECT id INTO v_id FROM cert.task_type WHERE name=p_name;
  RETURN v_id;
END $$ LANGUAGE plpgsql;

-- Authorization references the order, so it goes first.
CREATE OR REPLACE FUNCTION cert.retire_order(p_job bigint)
RETURNS void AS $$
BEGIN
  DELETE FROM cert.acme_authorization
    WHERE acme_order_id IN (SELECT id FROM cert.acme_order WHERE cert_job_id=p_job);
  DELETE FROM cert.acme_order WHERE cert_job_id=p_job;
END $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION cert.domain_purge(p_domain bigint)
RETURNS void AS $$
BEGIN
  DELETE FROM cert.cdn_job WHERE cdn_id IN (SELECT id FROM cert.cdn WHERE domain_id=p_domain);
  DELETE FROM cert.cdn WHERE domain_id=p_domain;
  DELETE FROM cert.acme_authorization
    WHERE acme_order_id IN (SELECT id FROM cert.acme_order
      WHERE cert_job_id IN (SELECT id FROM cert.cert_job WHERE domain_id=p_domain));
  DELETE FROM cert.acme_order
    WHERE cert_job_id IN (SELECT id FROM cert.cert_job WHERE domain_id=p_domain);
  DELETE FROM cert.cert_job WHERE domain_id=p_domain;
  DELETE FROM cert.dns_job
    WHERE record_set_id IN (SELECT id FROM cert.challenge_record_set WHERE domain_id=p_domain);
  DELETE FROM cert.challenge_value
    WHERE record_set_id IN (SELECT id FROM cert.challenge_record_set WHERE domain_id=p_domain);
  DELETE FROM cert.challenge_record_set WHERE domain_id=p_domain;
  DELETE FROM cert.cert WHERE domain_id=p_domain;
  DELETE FROM cert.cf_cert
    WHERE cf_hostname_id IN (SELECT id FROM cert.cf_hostname WHERE domain_id=p_domain);
  DELETE FROM cert.cf_hostname WHERE domain_id=p_domain;
  DELETE FROM cert.domain WHERE id=p_domain;
END $$ LANGUAGE plpgsql;

-- Domains that are due for a new order.
CREATE OR REPLACE FUNCTION cert.renewal_domains(p_min integer, p_limit integer)
RETURNS TABLE(due_domain bigint) AS $$
BEGIN
  RETURN QUERY
    SELECT d.id FROM cert.domain d
    WHERE d.active AND d.renew_ts <= p_min
    AND NOT EXISTS (SELECT FROM cert.challenge_record_set r
      JOIN cert.challenge_value v ON v.record_set_id=r.id
      WHERE r.domain_id=d.id AND r.kind=1)
    AND EXISTS (SELECT FROM cert.cdn WHERE domain_id=d.id AND active)
    AND NOT EXISTS (SELECT FROM cert.cert_job WHERE domain_id=d.id)
    ORDER BY d.renew_ts,d.id LIMIT p_limit;
END $$ LANGUAGE plpgsql;

-- Jobs in backoff whose DNS records are gone and that still have a target.
CREATE OR REPLACE FUNCTION cert.retry_jobs(p_min integer)
RETURNS TABLE(due_job bigint) AS $$
BEGIN
  RETURN QUERY
    SELECT j.id FROM cert.cert_job j
    WHERE j.state=9 AND j.next_ts <= p_min
    AND NOT EXISTS (SELECT FROM cert.challenge_record_set r
      JOIN cert.challenge_value v ON v.record_set_id=r.id
      WHERE r.domain_id=j.domain_id AND r.kind=1)
    AND EXISTS (SELECT FROM cert.cdn WHERE domain_id=j.domain_id AND active)
    ORDER BY j.next_ts,j.id;
END $$ LANGUAGE plpgsql;

-- Create queued orders, requeue retries and claim due jobs in one call.
CREATE OR REPLACE FUNCTION cert.cert_job_claim(
  p_min integer,
  p_lease integer,
  p_renew integer,
  p_limit integer
)
RETURNS TABLE(job_id bigint, job_domain bigint, job_state smallint, job_expire integer) AS $$
BEGIN
  INSERT INTO cert.cert_job(domain_id,state,expire_ts,next_ts)
    SELECT due_domain,0,p_min + p_lease,p_min FROM cert.renewal_domains(p_min,p_renew)
    ON CONFLICT DO NOTHING;
  UPDATE cert.cert_job j SET id=DEFAULT,state=0,expire_ts=p_min + p_lease
    WHERE j.state=9 AND j.id IN (
      SELECT r.id FROM cert.cert_job r JOIN cert.retry_jobs(p_min) t ON t.due_job=r.id
      WHERE r.state=9 ORDER BY r.next_ts,r.id LIMIT p_limit FOR UPDATE OF r SKIP LOCKED);
  RETURN QUERY
    WITH due AS (
      SELECT j.id FROM cert.cert_job j
      WHERE j.state<>9 AND j.next_ts <= p_min AND j.expire_ts > p_min
      ORDER BY j.next_ts,j.id LIMIT p_limit FOR UPDATE SKIP LOCKED)
    UPDATE cert.cert_job j SET next_ts=p_min + 1 FROM due
    WHERE j.id=due.id
    RETURNING j.id,j.domain_id,j.state,j.expire_ts;
END $$ LANGUAGE plpgsql;

-- Retire cleanup-only jobs without dropping an upload or its retry history.
DO $$
BEGIN
  DROP FUNCTION IF EXISTS cert.edge_claim(integer,jsonb);
  DROP FUNCTION IF EXISTS cert.esa_enqueue();
  DROP TABLE IF EXISTS cert.edge_cleanup;
  IF EXISTS (SELECT FROM information_schema.columns
    WHERE table_schema='cert' AND table_name='cdn_job' AND column_name='state') THEN
    DROP FUNCTION IF EXISTS cert.cdn_claim(integer,integer,integer);
    DELETE FROM cert.task_retry r USING cert.cdn_job j,cert.task_type t
      WHERE j.state=2 AND r.subject_id=j.cdn_id AND r.task_type_id=t.id AND t.name='cdn_sync';
    DELETE FROM cert.cdn_job WHERE state=2;
    ALTER TABLE cert.cdn_job DROP CONSTRAINT IF EXISTS cdn_job_state_check;
    ALTER TABLE cert.cdn_job DROP COLUMN state;
  END IF;
END $$;

-- Distribution: wake reconciled bindings, then claim due jobs with their material.
CREATE OR REPLACE FUNCTION cert.cdn_claim(
  p_min integer,
  p_lease integer,
  p_limit integer
)
RETURNS TABLE(job_id bigint, job_cdn bigint, job_crt text, job_key text) AS $$
BEGIN
  WITH due AS (
    UPDATE cert.cdn SET reconcile_ts=0
    WHERE active AND reconcile_ts > 0 AND reconcile_ts <= p_min
    RETURNING id)
  INSERT INTO cert.cdn_job(cdn_id) SELECT id FROM due ON CONFLICT DO NOTHING;
  RETURN QUERY
    WITH due AS (
      SELECT id FROM cert.cdn_job
      WHERE next_ts <= p_min ORDER BY next_ts,id LIMIT p_limit FOR UPDATE SKIP LOCKED)
    UPDATE cert.cdn_job j SET next_ts=p_lease
    FROM due,cert.cdn b LEFT JOIN cert.cert c ON c.domain_id=b.domain_id
    WHERE j.id=due.id AND j.cdn_id=b.id
    RETURNING j.id,j.cdn_id,c.crt,c.key;
END $$ LANGUAGE plpgsql;

-- One call per DNS tick: recover obligations, then claim a slot for publishing
-- and one for cleaning. Rows keep the lease in the return payload.
CREATE OR REPLACE FUNCTION cert.dns_claim(
  p_min integer,
  p_lease integer,
  p_batch integer
)
RETURNS TABLE(
  due_record bigint,
  due_domain bigint,
  due_kind smallint,
  due_job bigint,
  due_name text,
  due_account bigint
) AS $$
BEGIN
  INSERT INTO cert.dns_job(record_set_id,next_ts)
    SELECT r.id,p_min FROM cert.challenge_record_set r
    WHERE r.lease_ts <= p_min
    AND EXISTS (SELECT FROM cert.challenge_value c
      WHERE c.record_set_id=r.id AND c.expire_ts <= p_min)
    AND NOT EXISTS (SELECT FROM cert.dns_job dj WHERE dj.record_set_id=r.id)
    ON CONFLICT DO NOTHING;
  RETURN QUERY
    WITH due AS (
      SELECT r.id,r.domain_id,r.kind,j.id AS dns_job_id,d.domain,d.account_id
      FROM cert.dns_job j
      JOIN cert.challenge_record_set r ON r.id=j.record_set_id
      JOIN cert.domain d ON d.id=r.domain_id
      WHERE j.next_ts <= p_min AND r.lease_ts <= p_min
      AND EXISTS (SELECT FROM cert.challenge_value c
        WHERE c.record_set_id=r.id AND c.expire_ts <= p_min)
      ORDER BY j.next_ts,r.id LIMIT p_batch FOR UPDATE OF r SKIP LOCKED)
    UPDATE cert.challenge_record_set r SET lease_ts=p_min + p_lease FROM due
    WHERE r.id=due.id
    RETURNING r.id,due.domain_id,due.kind,due.dns_job_id,due.domain,due.account_id;
  RETURN QUERY
    WITH due AS (
      SELECT r.id,r.domain_id,r.kind,j.id AS dns_job_id,d.domain,d.account_id
      FROM cert.dns_job j
      JOIN cert.challenge_record_set r ON r.id=j.record_set_id
      JOIN cert.domain d ON d.id=r.domain_id
      WHERE j.next_ts <= p_min AND r.lease_ts <= p_min
      AND NOT EXISTS (SELECT FROM cert.challenge_value c
        WHERE c.record_set_id=r.id AND c.expire_ts <= p_min)
      ORDER BY j.next_ts,r.id LIMIT p_batch FOR UPDATE OF r SKIP LOCKED)
    UPDATE cert.challenge_record_set r SET lease_ts=p_min + p_lease FROM due
    WHERE r.id=due.id
    RETURNING r.id,due.domain_id,due.kind,due.dns_job_id,due.domain,due.account_id;
END $$ LANGUAGE plpgsql;

-- The whole status page in one round trip. Identities are text so JSON cannot
-- lose 64-bit precision.
CREATE OR REPLACE FUNCTION cert.domain_state()
RETURNS jsonb AS $$
DECLARE
  v_domain jsonb;
BEGIN
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id', d.id::text,
    'domain', d.domain,
    'cloud', cl.name,
    'service', sv.name,
    'expire_ts', ce.expire_ts,
    'update_ts', ce.update_ts,
    'state', j.state,
    'next_ts', j.next_ts,
    'deadline', j.expire_ts,
    'retry', coalesce(t.attempt,0),
    'err', coalesce(t.err,0),
    'dns_li', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'kind', r.kind,
        'lease_ts', r.lease_ts,
        'next_ts', dj.next_ts,
        'retry', coalesce(dt.attempt,0)) ORDER BY r.kind)
      FROM cert.challenge_record_set r
      LEFT JOIN cert.dns_job dj ON dj.record_set_id=r.id
      LEFT JOIN cert.task_type dtt ON dtt.name='dns_challenge'
      LEFT JOIN cert.task_retry dt ON dt.task_type_id=dtt.id AND dt.subject_id=r.id
      WHERE r.domain_id=d.id
      AND EXISTS (SELECT FROM cert.challenge_value WHERE record_set_id=r.id)
    ), '[]'::jsonb),
    'cdn_li', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', b.id::text,
        'job_id', cj.id::text,
        'cloud', bcl.name,
        'service', bsv.name,
        'next_ts', cj.next_ts,
        'retry', coalesce(ct.attempt,0),
        'err', coalesce(ct.err,0)) ORDER BY b.id)
      FROM cert.cdn b
      JOIN cert.account ba ON ba.id=b.account_id
      JOIN cert.service bsv ON bsv.id=ba.service_id
      JOIN cert.cloud bcl ON bcl.id=bsv.cloud_id
      LEFT JOIN cert.cdn_job cj ON cj.cdn_id=b.id
      LEFT JOIN cert.task_type ctt ON ctt.name='cdn_sync'
      LEFT JOIN cert.task_retry ct ON ct.task_type_id=ctt.id AND ct.subject_id=b.id
      WHERE b.domain_id=d.id AND b.active
    ), '[]'::jsonb)
  ) ORDER BY d.id), '[]'::jsonb)
  INTO v_domain
  FROM cert.domain d
  JOIN cert.account a ON a.id=d.account_id
  JOIN cert.service sv ON sv.id=a.service_id
  JOIN cert.cloud cl ON cl.id=sv.cloud_id
  LEFT JOIN cert.cert ce ON ce.domain_id=d.id
  LEFT JOIN cert.cert_job j ON j.domain_id=d.id
  LEFT JOIN cert.task_type tt ON tt.name='cert_issue'
  LEFT JOIN cert.task_retry t ON t.task_type_id=tt.id AND t.subject_id=d.id
  WHERE d.active;
  RETURN v_domain;
END $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION cert.view_state()
RETURNS jsonb AS $$
DECLARE
  v_saas jsonb;
BEGIN
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'hostname', d.domain,
    'host_status', f.status,
    'ssl_status', s.status,
    'expire_ts', s.expire_ts,
    'check_ts', f.check_ts,
    'next_ts', f.next_ts,
    'retry', coalesce(t.attempt,0),
    'err', coalesce(t.err,0)) ORDER BY d.id), '[]'::jsonb)
  INTO v_saas
  FROM cert.cf_hostname f
  JOIN cert.domain d ON d.id=f.domain_id
  LEFT JOIN cert.cf_cert s ON s.cf_hostname_id=f.id
  LEFT JOIN cert.task_type tt ON tt.name='cf_hostname_check'
  LEFT JOIN cert.task_retry t ON t.task_type_id=tt.id AND t.subject_id=f.id
  WHERE d.active;

  RETURN jsonb_build_object('domain_li', cert.domain_state(), 'saas', v_saas);
END $$ LANGUAGE plpgsql;

-- The previous failure count determines both the delay and exhaustion.
CREATE OR REPLACE FUNCTION cert.exhausted(p_prior integer)
RETURNS boolean LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT p_prior >= 5
$$;

CREATE OR REPLACE FUNCTION cert.retry_at(p_min integer,p_prior integer)
RETURNS integer LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT p_min + CASE WHEN cert.exhausted(p_prior) THEN 1440 ELSE least(60,5 << p_prior) END
$$;

CREATE OR REPLACE FUNCTION cert.task_fail(p_name text,p_subject bigint,p_err integer)
RETURNS integer LANGUAGE sql AS $$
  INSERT INTO cert.task_retry AS r(task_type_id,subject_id,attempt,err)
    VALUES (cert.task_type_get(p_name),p_subject,1,p_err)
    ON CONFLICT(task_type_id,subject_id) DO UPDATE SET attempt=r.attempt+1,err=excluded.err
    RETURNING attempt::integer
$$;

CREATE OR REPLACE FUNCTION cert.task_clear(p_name text,p_subject bigint)
RETURNS void LANGUAGE sql AS $$
  DELETE FROM cert.task_retry WHERE subject_id=p_subject AND
    task_type_id=(SELECT id FROM cert.task_type WHERE name=p_name)
$$;

CREATE OR REPLACE FUNCTION cert.task_purge()
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM cert.task_retry r USING cert.task_type t
  WHERE r.task_type_id=t.id AND CASE t.name
    WHEN 'cert_issue' THEN NOT EXISTS (SELECT FROM cert.cert_job WHERE domain_id=r.subject_id)
    WHEN 'cdn_sync' THEN NOT EXISTS (SELECT FROM cert.cdn_job WHERE cdn_id=r.subject_id)
    WHEN 'dns_challenge' THEN NOT EXISTS (SELECT FROM cert.dns_job WHERE record_set_id=r.subject_id)
    WHEN 'cf_hostname_check' THEN NOT EXISTS (SELECT FROM cert.cf_hostname WHERE id=r.subject_id)
    ELSE false END;
END $$;

CREATE OR REPLACE FUNCTION cert.challenge_enqueue(
  p_domain bigint,p_kind integer,p_value text,p_min integer,p_deadline integer
) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE
  v_record bigint;
  v_value bigint;
BEGIN
  INSERT INTO cert.challenge_record_set(domain_id,kind) VALUES (p_domain,p_kind)
    ON CONFLICT(domain_id,kind) DO UPDATE SET kind=excluded.kind RETURNING id INTO v_record;
  INSERT INTO cert.dns_job(record_set_id,next_ts) VALUES(v_record,p_min)
    ON CONFLICT(record_set_id) DO UPDATE SET id=DEFAULT,next_ts=excluded.next_ts;
  PERFORM cert.task_clear('dns_challenge',v_record);
  INSERT INTO cert.challenge_value(record_set_id,value,expire_ts) VALUES(v_record,p_value,p_deadline)
    ON CONFLICT(record_set_id,value) DO UPDATE SET expire_ts=excluded.expire_ts
    RETURNING id INTO v_value;
  RETURN v_value;
END $$;

CREATE OR REPLACE FUNCTION cert.challenge_release(p_domain bigint,p_kind integer,p_min integer)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_record bigint;
BEGIN
  SELECT id INTO v_record FROM cert.challenge_record_set
    WHERE domain_id=p_domain AND kind=p_kind FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE cert.challenge_value SET expire_ts=p_min
    WHERE record_set_id=v_record AND expire_ts>p_min;
  IF FOUND THEN
    PERFORM cert.task_clear('dns_challenge',v_record);
    UPDATE cert.dns_job SET next_ts=p_min WHERE record_set_id=v_record;
  END IF;
END $$;

-- Check the generation and lease before touching the order or its retry count.
CREATE OR REPLACE FUNCTION cert.job_fail(p_job bigint,p_min integer,p_err integer,p_lease integer)
RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  v_domain bigint;
  v_prior integer;
  v_next integer;
BEGIN
  SELECT domain_id INTO v_domain FROM cert.cert_job
    WHERE id=p_job AND next_ts=p_lease AND state<>9
      AND (p_err=1 OR state<>3) FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  v_prior := cert.task_fail('cert_issue',v_domain,p_err)-1;
  v_next := cert.retry_at(p_min,v_prior);
  PERFORM cert.retire_order(p_job);
  IF cert.exhausted(v_prior) THEN
    PERFORM cert.task_clear('cert_issue',v_domain);
    UPDATE cert.domain SET renew_ts=v_next WHERE id=v_domain;
    DELETE FROM cert.cert_job WHERE id=p_job;
  ELSE
    UPDATE cert.cert_job SET state=9,next_ts=v_next WHERE id=p_job;
  END IF;
  PERFORM cert.challenge_release(v_domain,1,p_min);
  RETURN true;
END $$;

-- Sweep expired orders and return only the fields needed for each next step.
CREATE OR REPLACE FUNCTION cert.acme_claim(p_min integer)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  v_job record;
  v_rows jsonb;
BEGIN
  FOR v_job IN SELECT id,next_ts FROM cert.cert_job WHERE state<>9 AND expire_ts<=p_min
    ORDER BY expire_ts,id LIMIT 16 FOR UPDATE SKIP LOCKED
  LOOP
    PERFORM cert.job_fail(v_job.id,p_min,1,v_job.next_ts);
  END LOOP;
  SELECT jsonb_agg(jsonb_build_array(j.job_id::text,j.job_domain::text,j.job_state,
    CASE WHEN j.job_state>=2 THEN o.order_url END,
    CASE WHEN j.job_state=2 THEN o.finalize_url END,
    o.pending_key IS NOT NULL,
    CASE WHEN j.job_state=1 THEN (
      SELECT jsonb_agg(jsonb_build_array(a.url,c.value) ORDER BY a.id)
      FROM cert.acme_authorization a JOIN cert.challenge_value c ON c.id=a.challenge_id
      WHERE a.acme_order_id=o.id) END)) INTO v_rows
  FROM cert.cert_job_claim(p_min,15,2,4) j
  LEFT JOIN cert.acme_order o ON o.cert_job_id=j.job_id;
  RETURN coalesce(v_rows,'[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION cert.acme_open(
  p_job bigint,p_min integer,p_order text,p_url text,p_items jsonb
) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_domain bigint;
  v_deadline integer;
  v_order bigint;
BEGIN
  UPDATE cert.cert_job SET state=CASE WHEN jsonb_array_length(p_items)>0 THEN 1 ELSE 2 END
    WHERE id=p_job AND state=0 AND next_ts=p_min+1
    RETURNING domain_id,expire_ts INTO v_domain,v_deadline;
  IF NOT FOUND THEN RETURN; END IF;
  INSERT INTO cert.acme_order(cert_job_id,order_url,finalize_url)
    VALUES (p_job,p_order,p_url) RETURNING id INTO v_order;
  INSERT INTO cert.acme_authorization(acme_order_id,challenge_id,url)
    SELECT v_order,cert.challenge_enqueue(v_domain,1,item->>1,p_min,v_deadline),item->>0
    FROM jsonb_array_elements(p_items) item;
END $$;

-- Store the key before contacting the CA. A lost reply must not cause a second finalize.
CREATE OR REPLACE FUNCTION cert.acme_prepare(p_job bigint,p_min integer,p_key text)
RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  UPDATE cert.cert_job SET state=3 WHERE id=p_job AND state=2 AND next_ts=p_min+1;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE cert.acme_order SET pending_key=p_key WHERE cert_job_id=p_job;
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing ACME order'; END IF;
  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION cert.acme_save(
  p_job bigint,p_min integer,p_crt text,p_expire integer,p_renew integer
) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_domain bigint;
  v_key text;
BEGIN
  SELECT j.domain_id,o.pending_key INTO v_domain,v_key
    FROM cert.cert_job j JOIN cert.acme_order o ON o.cert_job_id=j.id
    WHERE j.id=p_job AND j.state=3 AND j.next_ts=p_min+1 AND o.pending_key IS NOT NULL
    FOR UPDATE OF j;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM cert.retire_order(p_job);
  DELETE FROM cert.cert_job WHERE id=p_job;
  PERFORM cert.task_clear('cert_issue',v_domain);
  INSERT INTO cert.cert(domain_id,crt,key,expire_ts,update_ts)
    VALUES(v_domain,p_crt,v_key,p_expire,p_min)
    ON CONFLICT(domain_id) DO UPDATE SET crt=excluded.crt,key=excluded.key,
      expire_ts=excluded.expire_ts,update_ts=excluded.update_ts;
  UPDATE cert.domain SET renew_ts=p_renew WHERE id=v_domain;
  PERFORM cert.challenge_release(v_domain,1,p_min);
END $$;

-- Resolve the full site snapshot atomically. Payloads contain identities only.
-- p_site rows are [domain, DNS index, CDN indices] into the 1-based account list.
CREATE OR REPLACE FUNCTION cert.domain_sync(p_account jsonb, p_site jsonb)
RETURNS TABLE(site_id text, dns_id text, cdn_li jsonb) AS $$
DECLARE
  v_account bigint[];
  v_changed boolean;
  v_job record;
  v_domain bigint;
BEGIN
  -- Serialize cold starts and account reclamation without blocking readers.
  LOCK TABLE cert.account IN EXCLUSIVE MODE;

  SELECT array_agg(coalesce(a.id,cert.account_get(x->>0,x->>1,x->>2)) ORDER BY n)
    INTO v_account FROM jsonb_array_elements(p_account) WITH ORDINALITY AS t(x,n)
    LEFT JOIN cert.cloud c ON c.name=x->>0
    LEFT JOIN cert.service s ON s.cloud_id=c.id AND s.name=x->>1
    LEFT JOIN cert.user u ON u.name=x->>2
    LEFT JOIN cert.account a ON a.service_id=s.id AND a.user_id=u.id;

  INSERT INTO cert.domain(domain,account_id)
    SELECT x->>0,v_account[(x->>1)::integer] FROM jsonb_array_elements(p_site) x
    LEFT JOIN cert.domain d ON d.domain=x->>0
    WHERE d.id IS NULL OR NOT d.active OR d.account_id<>v_account[(x->>1)::integer]
    ON CONFLICT(domain) DO UPDATE SET account_id=excluded.account_id,active=true;
  v_changed := FOUND;

  WITH desired AS (
    SELECT d.id AS domain_id,v_account[k::integer] AS account_id
    FROM jsonb_array_elements(p_site) x
    JOIN cert.domain d ON d.domain=x->>0
    CROSS JOIN LATERAL jsonb_array_elements_text(x->2) k
  ), enabled AS (
    INSERT INTO cert.cdn(domain_id,account_id)
      SELECT w.domain_id,w.account_id FROM desired w
      LEFT JOIN cert.cdn b USING(domain_id,account_id)
      WHERE b.id IS NULL OR NOT b.active
      ON CONFLICT(domain_id,account_id) DO UPDATE SET active=true,reconcile_ts=0
  )
  UPDATE cert.cdn b SET active=false WHERE b.active AND NOT EXISTS (
    SELECT FROM desired w WHERE w.domain_id=b.domain_id AND w.account_id=b.account_id);
  v_changed := v_changed OR FOUND;

  UPDATE cert.domain d SET active=false,renew_ts=0 WHERE d.active
    AND NOT EXISTS (SELECT FROM jsonb_array_elements(p_site) x WHERE x->>0=d.domain);
  IF FOUND OR v_changed THEN
    FOR v_job IN SELECT j.id,j.domain_id FROM cert.cert_job j WHERE NOT EXISTS (
      SELECT FROM cert.cdn b WHERE b.domain_id=j.domain_id AND b.active)
      ORDER BY j.id FOR UPDATE
    LOOP
      PERFORM cert.retire_order(v_job.id);
      DELETE FROM cert.cert_job WHERE id=v_job.id;
      UPDATE cert.challenge_value v SET expire_ts=0 FROM cert.challenge_record_set r
        WHERE r.id=v.record_set_id AND r.domain_id=v_job.domain_id AND r.kind=1;
    END LOOP;

    -- Preserve the DNS account until outstanding TXT records are cleaned up.
    DELETE FROM cert.cert c USING cert.domain d WHERE d.id=c.domain_id AND NOT d.active;
    UPDATE cert.challenge_value v SET expire_ts=0
      FROM cert.challenge_record_set r JOIN cert.domain d ON d.id=r.domain_id
      WHERE r.id=v.record_set_id AND NOT d.active AND v.expire_ts<>0;
    v_changed := true;
  END IF;

  FOR v_domain IN SELECT d.id FROM cert.domain d WHERE NOT d.active AND NOT EXISTS (
    SELECT FROM cert.challenge_record_set r JOIN cert.challenge_value v ON v.record_set_id=r.id
    WHERE r.domain_id=d.id) ORDER BY d.id FOR UPDATE
  LOOP
    PERFORM cert.domain_purge(v_domain);
    v_changed := true;
  END LOOP;

  IF v_changed THEN
    PERFORM cert.task_purge();
    DELETE FROM cert.account a WHERE NOT EXISTS (SELECT FROM cert.domain WHERE account_id=a.id)
      AND NOT EXISTS (SELECT FROM cert.cdn WHERE account_id=a.id);
    DELETE FROM cert.user u WHERE NOT EXISTS (SELECT FROM cert.account WHERE user_id=u.id);
  END IF;

  RETURN QUERY
    SELECT d.id::text,d.account_id::text,(
      SELECT coalesce(jsonb_agg(b.id::text ORDER BY idx),'[]'::jsonb)
      FROM jsonb_array_elements_text(x->2) WITH ORDINALITY AS bindings(k,idx)
      JOIN cert.cdn b ON b.domain_id=d.id AND b.account_id=v_account[k::integer])
    FROM jsonb_array_elements(p_site) WITH ORDINALITY AS sites(x,n)
    JOIN cert.domain d ON d.domain=x->>0 ORDER BY n;
END $$ LANGUAGE plpgsql STRICT;

-- Each TXT group is leased together with the exact values seen at claim time.
CREATE OR REPLACE FUNCTION cert.dns_batch(p_min integer)
RETURNS jsonb LANGUAGE sql AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_array(due_record::text,due_domain::text,
    due_kind,due_job::text,due_name,due_account::text,(
      SELECT jsonb_agg(jsonb_build_array(c.id::text,c.value,c.owned,c.expire_ts) ORDER BY c.id)
      FROM cert.challenge_value c WHERE c.record_set_id=due_record
    ))),'[]'::jsonb) FROM cert.dns_claim(p_min,2,2)
$$;

-- Commit the ownership decision before contacting the provider to write TXT.
DROP FUNCTION IF EXISTS cert.dns_own(bigint,bigint,integer,jsonb);
CREATE OR REPLACE FUNCTION cert.dns_own(p_min integer,p_groups jsonb)
RETURNS SETOF text LANGUAGE plpgsql AS $$
DECLARE
  item record;
BEGIN
  FOR item IN
    SELECT r.id,g->2 AS vals FROM jsonb_array_elements(p_groups) g
    JOIN cert.challenge_record_set r ON r.id=(g->>0)::bigint
    JOIN cert.dns_job j ON j.record_set_id=r.id AND j.id=(g->>1)::bigint
    WHERE r.lease_ts=p_min+2 ORDER BY r.id FOR UPDATE OF r,j
  LOOP
    -- Validate each group independently. Lock values in a stable order.
    IF (SELECT count(*) FROM (
      SELECT c.id FROM cert.challenge_value c
      JOIN jsonb_array_elements(item.vals) v ON c.id=(v->>0)::bigint
      WHERE c.record_set_id=item.id AND c.expire_ts=(v->>1)::integer
        AND c.owned IS NOT DISTINCT FROM (v->>2)::boolean
        AND (c.expire_ts>p_min OR c.owned)
      ORDER BY c.id FOR UPDATE OF c
    ) valid)<>jsonb_array_length(item.vals) THEN CONTINUE; END IF;
    UPDATE cert.challenge_value c SET owned=(v->>3)::boolean
      FROM jsonb_array_elements(item.vals) v WHERE c.id=(v->>0)::bigint
        AND c.record_set_id=item.id AND c.owned IS NULL;
    RETURN NEXT item.id::text;
  END LOOP;
END $$;

-- Rows contain record, job, result (0 done, 1 error, 2 awaiting confirmation), expired ids.
CREATE OR REPLACE FUNCTION cert.dns_finish(p_min integer,p_results jsonb)
RETURNS TABLE(failed_record text,gave_up boolean) LANGUAGE plpgsql AS $$
DECLARE
  v_row jsonb;
  v_record bigint;
  v_job bigint;
  v_status integer;
  v_prior integer;
  v_next integer;
  v_deadline integer;
  v_expired bigint[];
BEGIN
  FOR v_row IN SELECT value FROM jsonb_array_elements(p_results)
  LOOP
    v_record := (v_row->>0)::bigint;
    v_job := (v_row->>1)::bigint;
    v_status := (v_row->>2)::integer;
    PERFORM FROM cert.challenge_record_set r JOIN cert.dns_job j ON j.record_set_id=r.id
      WHERE r.id=v_record AND r.lease_ts=p_min+2 AND j.id=v_job FOR UPDATE OF r,j;
    IF NOT FOUND THEN CONTINUE; END IF;

    v_next := 0;
    IF v_status<>0 THEN
      v_prior := cert.task_fail('dns_challenge',v_record,0)-1;
      v_next := cert.retry_at(p_min,v_prior);
      IF v_status=1 THEN
        RETURN QUERY SELECT v_record::text,cert.exhausted(v_prior);
      END IF;
      IF NOT cert.exhausted(v_prior) THEN
        SELECT min(expire_ts) INTO v_deadline FROM cert.challenge_value WHERE record_set_id=v_record;
        UPDATE cert.dns_job SET next_ts=CASE WHEN v_status=2 THEN p_min+1
          WHEN v_deadline>p_min THEN least(v_next,v_deadline) ELSE v_next END WHERE id=v_job;
        UPDATE cert.challenge_record_set SET lease_ts=0 WHERE id=v_record;
        CONTINUE;
      END IF;
    ELSIF jsonb_array_length(v_row->3)>0 THEN
      SELECT array_agg(id) INTO v_expired FROM cert.challenge_value
        WHERE record_set_id=v_record AND expire_ts<=p_min
          AND id IN (SELECT value::bigint FROM jsonb_array_elements_text(v_row->3));
      DELETE FROM cert.acme_authorization WHERE challenge_id=ANY(v_expired);
      DELETE FROM cert.challenge_value WHERE id=ANY(v_expired);
    END IF;
    PERFORM cert.task_clear('dns_challenge',v_record);
    UPDATE cert.challenge_record_set SET lease_ts=v_next WHERE id=v_record;
    DELETE FROM cert.dns_job WHERE id=v_job;
  END LOOP;
END $$;

-- Keep slow provider calls outside the transaction. Each row is one outcome:
-- [job, 0, order, finalize, challenges], [job, 1], [job, 2, key], [job, 3, crt, expiry, renewal], [job, 9].
CREATE OR REPLACE FUNCTION cert.acme_finish(p_min integer,p_results jsonb)
RETURNS TABLE(job_id text,prepared boolean) LANGUAGE plpgsql AS $$
DECLARE
  v_row jsonb;
  v_job bigint;
BEGIN
  FOR v_row IN SELECT value FROM jsonb_array_elements(p_results)
  LOOP
    v_job := (v_row->>0)::bigint;
    BEGIN
      CASE (v_row->>1)::integer
        WHEN 0 THEN PERFORM cert.acme_open(v_job,p_min,v_row->>2,v_row->>3,v_row->4);
        WHEN 1 THEN
          UPDATE cert.cert_job SET state=2 WHERE id=v_job AND state=1 AND next_ts=p_min+1;
        WHEN 2 THEN
          IF cert.acme_prepare(v_job,p_min,v_row->>2) THEN
            RETURN QUERY SELECT v_job::text,true;
          END IF;
        WHEN 3 THEN
          PERFORM cert.acme_save(v_job,p_min,v_row->>2,(v_row->>3)::integer,(v_row->>4)::integer);
        WHEN 9 THEN
          IF cert.job_fail(v_job,p_min,2,p_min+1) THEN RETURN QUERY SELECT v_job::text,false; END IF;
      END CASE;
    EXCEPTION WHEN integrity_constraint_violation OR data_exception THEN
      -- Roll back only this order. Never retry finalization with a different key.
      PERFORM cert.job_fail(v_job,p_min,2,p_min+1);
      RETURN QUERY SELECT v_job::text,false;
    END;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION cert.work_due(p_min integer,p_saas boolean)
RETURNS TABLE(acme boolean,cf boolean,cdn boolean) LANGUAGE plpgsql AS $$
BEGIN
  RETURN QUERY SELECT
    EXISTS(SELECT FROM cert.retry_jobs(p_min))
      OR EXISTS(SELECT FROM cert.cert_job WHERE state<>9 AND (next_ts<=p_min OR expire_ts<=p_min))
      OR EXISTS(SELECT FROM cert.renewal_domains(p_min,1)),
    EXISTS(SELECT FROM cert.cf_hostname WHERE next_ts<=p_min)
      OR (p_saas AND NOT EXISTS(SELECT FROM cert.cf_hostname)),
    EXISTS(SELECT FROM cert.cdn_job WHERE next_ts<=p_min)
      OR EXISTS(SELECT FROM cert.cdn WHERE active AND reconcile_ts>0 AND reconcile_ts<=p_min);
END $$;

-- Sync identities on cold starts before claiming jobs in the same transaction.
CREATE OR REPLACE FUNCTION cert.tick(
  p_min integer,p_saas boolean,p_accounts jsonb DEFAULT NULL,p_sites jsonb DEFAULT NULL
) RETURNS TABLE(acme jsonb,dns jsonb,cdn jsonb,cf boolean,bindings jsonb) LANGUAGE plpgsql AS $$
DECLARE
  due record;
BEGIN
  IF p_sites IS NOT NULL THEN
    SELECT coalesce(jsonb_agg(jsonb_build_array(site_id,dns_id,cdn_li) ORDER BY ordinality),
      '[]'::jsonb) INTO bindings FROM cert.domain_sync(p_accounts,p_sites) WITH ORDINALITY;
  END IF;
  SELECT * INTO due FROM cert.work_due(p_min,p_saas);
  acme := CASE WHEN due.acme THEN cert.acme_claim(p_min) ELSE '[]'::jsonb END;
  dns := cert.dns_batch(p_min);
  cdn := '[]'::jsonb;
  IF due.cdn THEN
    SELECT coalesce(jsonb_agg(jsonb_build_array(job_id::text,job_cdn::text,
      job_crt,job_key)),'[]'::jsonb) INTO cdn FROM cert.cdn_claim(p_min,p_min+2,4);
  END IF;
  cf := due.cf;
  RETURN NEXT;
END $$;
