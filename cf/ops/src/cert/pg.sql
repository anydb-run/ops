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
    WHERE j.id IN (SELECT due_job FROM cert.retry_jobs(p_min));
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
CREATE OR REPLACE FUNCTION cert.view_state()
RETURNS jsonb AS $$
DECLARE
  v_domain jsonb;
  v_saas jsonb;
BEGIN
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id', d.id::text,
    'domain', d.domain,
    'cloud', cl.name,
    'service', sv.name,
    'user', us.name,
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
        'user', bus.name,
        'next_ts', cj.next_ts,
        'retry', coalesce(ct.attempt,0),
        'err', coalesce(ct.err,0)) ORDER BY b.id)
      FROM cert.cdn b
      JOIN cert.account ba ON ba.id=b.account_id
      JOIN cert.service bsv ON bsv.id=ba.service_id
      JOIN cert.cloud bcl ON bcl.id=bsv.cloud_id
      JOIN cert.user bus ON bus.id=ba.user_id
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
  JOIN cert.user us ON us.id=a.user_id
  LEFT JOIN cert.cert ce ON ce.domain_id=d.id
  LEFT JOIN cert.cert_job j ON j.domain_id=d.id
  LEFT JOIN cert.task_type tt ON tt.name='cert_issue'
  LEFT JOIN cert.task_retry t ON t.task_type_id=tt.id AND t.subject_id=d.id
  WHERE d.active;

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

  RETURN jsonb_build_object('domain_li', v_domain, 'saas', v_saas);
END $$ LANGUAGE plpgsql;
