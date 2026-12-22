-- Cloudflare identifiers are 128-bit UUIDs; BYTEA keeps the full bit pattern.
CREATE TABLE IF NOT EXISTS cert.cf_zone (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  uuid BYTEA NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS cert.cf_hostname (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  domain_id BIGINT NOT NULL REFERENCES cert.domain (id),
  zone_id BIGINT NOT NULL REFERENCES cert.cf_zone (id),
  uuid BYTEA,
  check_ts INTEGER,
  next_ts INTEGER NOT NULL DEFAULT 0,
  status SMALLINT NOT NULL DEFAULT 0 CHECK (status >= 0),
  UNIQUE (domain_id, zone_id)
);

CREATE INDEX IF NOT EXISTS cf_hostname_due ON cert.cf_hostname (next_ts, id);

-- The managed certificate can change independently of the hostname.
CREATE TABLE IF NOT EXISTS cert.cf_cert (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  cf_hostname_id BIGINT NOT NULL UNIQUE REFERENCES cert.cf_hostname (id),
  expire_ts INTEGER,
  validation_ts INTEGER,
  status SMALLINT NOT NULL CHECK (status >= 0)
);
