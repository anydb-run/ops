CREATE SCHEMA IF NOT EXISTS monitor;

-- Hosts and addresses mirror conf/HOST.js. The monitor sync is the only writer.
CREATE TABLE IF NOT EXISTS monitor.host (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS monitor.host_ip (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  host_id INTEGER NOT NULL REFERENCES monitor.host (id),
  ver SMALLINT NOT NULL CHECK (ver IN (4, 6)),
  ip TEXT NOT NULL,
  port INTEGER NOT NULL DEFAULT 22 CHECK (port > 0 AND port <= 65535),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE (host_id, ver, ip, port)
);

-- One row per address per minute. Only the newest row of an address is read.
CREATE TABLE IF NOT EXISTS monitor.ping (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ip_id INTEGER NOT NULL REFERENCES monitor.host_ip (id),
  ts INTEGER NOT NULL,
  ms SMALLINT NOT NULL,
  retry SMALLINT NOT NULL DEFAULT 0 CHECK (retry >= 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS uidx_ping_ip_ts ON monitor.ping (ip_id, ts);
