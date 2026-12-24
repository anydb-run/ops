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

-- Parse the same leading tuple for configuration and completed probes.
CREATE OR REPLACE FUNCTION monitor.target_li(p_rows jsonb)
RETURNS TABLE(name text,ver smallint,ip text,port integer,pos bigint)
LANGUAGE sql IMMUTABLE AS $$
  SELECT v->>0,(v->>1)::smallint,v->>2,(v->>3)::integer,min(ord)
  FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS t(v,ord)
  GROUP BY 1,2,3,4
$$;

-- Never recycle address ids: a disabled address still owns its history.
CREATE OR REPLACE FUNCTION monitor.host_sync(p_rows jsonb)
RETURNS TABLE(id integer,host_id integer,name text,ver smallint,ip text,port integer)
LANGUAGE plpgsql AS $$
BEGIN
  IF p_rows IS NULL THEN RAISE EXCEPTION 'missing monitor targets'; END IF;
  IF EXISTS (
    SELECT FROM monitor.target_li(p_rows) t FULL JOIN (
      SELECT h.name,i.ver,i.ip,i.port FROM monitor.host_ip i
      JOIN monitor.host h ON h.id=i.host_id WHERE i.active
    ) a USING (name,ver,ip,port) WHERE t.pos IS NULL OR a.name IS NULL
  ) THEN
    LOCK TABLE monitor.host_ip IN EXCLUSIVE MODE;
    INSERT INTO monitor.host(name)
      SELECT t.name FROM monitor.target_li(p_rows) t
      WHERE NOT EXISTS (SELECT FROM monitor.host h WHERE h.name=t.name)
      GROUP BY t.name ORDER BY min(t.pos)
      ON CONFLICT DO NOTHING;

    WITH desired AS MATERIALIZED (
      SELECT h.id AS host_id,t.ver,t.ip,t.port,t.pos
      FROM monitor.target_li(p_rows) t JOIN monitor.host h ON h.name=t.name
    ), changed AS (
      SELECT i.id, d.pos IS NOT NULL AS active FROM monitor.host_ip i
      LEFT JOIN desired d USING(host_id,ver,ip,port)
      WHERE i.active<>(d.pos IS NOT NULL)
    ), toggled AS (
      UPDATE monitor.host_ip i SET active=c.active FROM changed c WHERE i.id=c.id
    )
    INSERT INTO monitor.host_ip(host_id,ver,ip,port)
      SELECT d.host_id,d.ver,d.ip,d.port FROM desired d
      LEFT JOIN monitor.host_ip i USING(host_id,ver,ip,port)
      WHERE i.id IS NULL ORDER BY d.pos;
  END IF;

  RETURN QUERY SELECT i.id,i.host_id,h.name,i.ver,i.ip,i.port
    FROM monitor.host_ip i JOIN monitor.host h ON h.id=i.host_id
    WHERE i.active ORDER BY i.id;
END $$;

-- Use the end of each (ip_id,ts) range rather than aggregating history.
CREATE OR REPLACE FUNCTION monitor.latest(p_ip integer)
RETURNS TABLE(ts integer,ms smallint,retry smallint)
LANGUAGE sql STABLE AS $$
  SELECT p.ts,p.ms,p.retry FROM monitor.ping p
    WHERE p.ip_id=p_ip ORDER BY p.ts DESC LIMIT 1
$$;

CREATE OR REPLACE FUNCTION monitor.view_state(p_conf jsonb)
RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('ok',true,'host_li',coalesce(jsonb_agg(
    jsonb_build_object('id',i.id,'name',i.name,'ver',i.ver,'ip',i.ip,'port',i.port,
      'ts',p.ts,'ms',p.ms,'retry',p.retry) ORDER BY i.id),'[]'::jsonb))
  FROM monitor.host_sync(p_conf) i LEFT JOIN LATERAL monitor.latest(i.id) p ON true
$$;

-- Store the probes directly, without sending a copy of the whole batch back.
CREATE OR REPLACE FUNCTION monitor.ping_save(p_rows jsonb,p_cutoff integer,p_min integer)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO monitor.ping(ip_id,ts,ms,retry)
    SELECT i.id,p_min,(p_rows->(t.pos::integer-1)->>4)::smallint,
      (p_rows->(t.pos::integer-1)->>5)::smallint
    FROM monitor.host_sync(p_rows) i
    JOIN monitor.target_li(p_rows) t USING(name,ver,ip,port)
    ORDER BY i.id
    ON CONFLICT (ip_id,ts) DO NOTHING;
  IF p_cutoff IS NOT NULL THEN
    DELETE FROM monitor.ping WHERE ip_id IN (SELECT id FROM monitor.host_ip) AND ts<p_cutoff;
  END IF;
END $$;
