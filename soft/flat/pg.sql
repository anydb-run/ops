CREATE SCHEMA IF NOT EXISTS flat;

CREATE TABLE IF NOT EXISTS flat.zone (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  apex TEXT NOT NULL UNIQUE
);

-- A provider may assign different hosts to different customers.
CREATE TABLE IF NOT EXISTS flat.source (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provider SMALLINT NOT NULL,
  target TEXT NOT NULL,
  subnet TEXT NOT NULL,
  UNIQUE (provider,target,subnet)
);

-- A and AAAA share a lease because CNAME conflicts with both.
CREATE TABLE IF NOT EXISTS flat.route (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  zone_id BIGINT NOT NULL REFERENCES flat.zone(id),
  line TEXT NOT NULL,
  source_id BIGINT NOT NULL REFERENCES flat.source(id),
  next_ts INTEGER NOT NULL DEFAULT 0,
  lease_ts INTEGER NOT NULL DEFAULT 0,
  ok_ts INTEGER,
  attempt SMALLINT NOT NULL DEFAULT 0 CHECK (attempt BETWEEN 0 AND 6),
  err SMALLINT NOT NULL DEFAULT 0,
  empty6 BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE (zone_id,line)
);

-- Keep in-flight leases during upgrade. Only the old layout lacks provider IDs.
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_attribute WHERE attrelid='flat.route'::regclass
             AND attname='target' AND NOT attisdropped) THEN
    ALTER TABLE flat.route ADD COLUMN source_id bigint REFERENCES flat.source(id);
    INSERT INTO flat.source(provider,target,subnet)
      SELECT DISTINCT 0,target,subnet FROM flat.route ON CONFLICT DO NOTHING;
    UPDATE flat.route r SET source_id=s.id FROM flat.source s
      WHERE s.provider=0 AND (s.target,s.subnet)=(r.target,r.subnet);
    ALTER TABLE flat.route ALTER COLUMN source_id SET NOT NULL,
      DROP COLUMN target, DROP COLUMN subnet;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS route_due ON flat.route(next_ts,id);
CREATE INDEX IF NOT EXISTS route_source ON flat.route(source_id,next_ts,id);

DROP FUNCTION IF EXISTS flat.claim(jsonb,integer,integer);

-- Input is the complete set of [apex,line,target,subnet,provider], never credentials.
CREATE OR REPLACE FUNCTION flat.claim(p_conf jsonb,p_min integer,p_per_provider integer,p_limit integer)
RETURNS TABLE(job text,apex_name text,dns_line text,host text,ecs text,lease integer,missing6 boolean,src text)
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO flat.zone(apex)
    SELECT DISTINCT c->>0 FROM jsonb_array_elements(p_conf) c
    WHERE NOT EXISTS (SELECT FROM flat.zone WHERE apex=c->>0)
    ON CONFLICT DO NOTHING;

  INSERT INTO flat.source(provider,target,subnet)
    SELECT DISTINCT (c->>4)::smallint,c->>2,c->>3 FROM jsonb_array_elements(p_conf) c
    WHERE NOT EXISTS (SELECT FROM flat.source s WHERE
      (s.provider,s.target,s.subnet)=((c->>4)::smallint,c->>2,c->>3))
    ON CONFLICT DO NOTHING;

  INSERT INTO flat.route AS r(zone_id,line,source_id)
    SELECT z.id,c->>1,s.id FROM jsonb_array_elements(p_conf) c
    JOIN flat.zone z ON z.apex=c->>0
    JOIN flat.source s ON (s.provider,s.target,s.subnet)=((c->>4)::smallint,c->>2,c->>3)
    LEFT JOIN flat.route old ON old.zone_id=z.id AND old.line=c->>1
    WHERE old.id IS NULL OR (old.lease_ts<=p_min AND old.source_id<>s.id)
    ON CONFLICT(zone_id,line) DO UPDATE
      SET id=DEFAULT,source_id=excluded.source_id,
          next_ts=0,lease_ts=0,ok_ts=NULL,attempt=0,err=0,empty6=false
      WHERE r.lease_ts<=p_min AND r.source_id<>excluded.source_id;

  DELETE FROM flat.route r USING flat.zone z
    WHERE r.zone_id=z.id AND r.lease_ts<=p_min AND NOT EXISTS (
      SELECT FROM jsonb_array_elements(p_conf) c WHERE c->>0=z.apex AND c->>1=r.line);
  DELETE FROM flat.zone z WHERE NOT EXISTS (SELECT FROM flat.route WHERE zone_id=z.id);
  DELETE FROM flat.source s WHERE NOT EXISTS (SELECT FROM flat.route WHERE source_id=s.id);

  -- Rank distinct lookups per CDN before bounding the total DNS fan-out.
  RETURN QUERY
    WITH ready AS (
      SELECT r.id,r.source_id,r.next_ts,z.apex,s.provider
      FROM jsonb_array_elements(p_conf) c
      JOIN flat.zone z ON z.apex=c->>0
      JOIN flat.route r ON r.zone_id=z.id AND r.line=c->>1
      JOIN flat.source s ON s.id=r.source_id
        AND (s.provider,s.target,s.subnet)=((c->>4)::smallint,c->>2,c->>3)
      WHERE r.next_ts<=p_min AND r.lease_ts<=p_min
        AND NOT EXISTS (SELECT FROM flat.route busy
          WHERE busy.zone_id=r.zone_id AND busy.lease_ts>p_min)
    ), ranked AS (
      SELECT d.source_id,row_number() OVER (PARTITION BY d.provider ORDER BY min(d.next_ts),min(d.id)) AS pos
      FROM ready d GROUP BY d.provider,d.source_id
    ), due AS (
      SELECT r.id,d.apex,s.id AS sid,s.target,s.subnet FROM ready d
      JOIN ranked k ON k.source_id=d.source_id AND k.pos<=p_per_provider
      JOIN flat.route r ON r.id=d.id
      JOIN flat.source s ON s.id=d.source_id
      WHERE r.lease_ts<=p_min AND r.next_ts<=p_min AND r.source_id=d.source_id
      ORDER BY d.next_ts,k.pos,d.id LIMIT p_limit FOR UPDATE OF r,s SKIP LOCKED
    )
    -- Reclaiming an abandoned lease breaks the sequence of confirmed empty answers.
    UPDATE flat.route r SET lease_ts=p_min+2,empty6=(r.lease_ts=0 AND r.empty6)
      FROM due WHERE r.id=due.id
      RETURNING r.id::text,due.apex,r.line,due.target,due.subnet,r.lease_ts,r.empty6,due.sid::text;
END $$;

-- A stale worker cannot finish a replacement or an expired lease.
CREATE OR REPLACE FUNCTION flat.finish(p_result jsonb,p_min integer)
RETURNS bigint LANGUAGE sql AS $$
  WITH done AS (
    UPDATE flat.route r SET
      lease_ts=0, err=(c->>2)::smallint,
      attempt=CASE WHEN c->>2='0' THEN 0 ELSE least(6,r.attempt+1) END,
      ok_ts=CASE WHEN c->>2='0' THEN p_min ELSE r.ok_ts END,
      empty6=CASE WHEN c->>2='0' THEN (c->>3)::boolean ELSE false END,
      next_ts=p_min+CASE WHEN c->>2<>'0' THEN least(30,1<<r.attempt)
                         WHEN s.subnet='' THEN 5 WHEN r.line='CN' THEN 2 ELSE 3 END
    FROM jsonb_array_elements(p_result) c,flat.source s
    WHERE r.source_id=s.id AND r.id=(c->>0)::bigint
      AND r.lease_ts=(c->>1)::integer AND r.lease_ts>p_min
    RETURNING 1
  ) SELECT count(*) FROM done;
$$;
