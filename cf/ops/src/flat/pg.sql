CREATE SCHEMA IF NOT EXISTS flat;

CREATE TABLE IF NOT EXISTS flat.zone (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  apex TEXT NOT NULL UNIQUE
);

-- A and AAAA share a lease because CNAME conflicts with both.
CREATE TABLE IF NOT EXISTS flat.route (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  zone_id BIGINT NOT NULL REFERENCES flat.zone(id),
  line TEXT NOT NULL,
  target TEXT NOT NULL,
  subnet TEXT NOT NULL,
  next_ts INTEGER NOT NULL DEFAULT 0,
  lease_ts INTEGER NOT NULL DEFAULT 0,
  ok_ts INTEGER,
  attempt SMALLINT NOT NULL DEFAULT 0 CHECK (attempt BETWEEN 0 AND 6),
  err SMALLINT NOT NULL DEFAULT 0,
  empty6 BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE (zone_id,line)
);
CREATE INDEX IF NOT EXISTS route_due ON flat.route(next_ts,id);

-- Input contains the full set of [apex,line,target,subnet], never credentials.
CREATE OR REPLACE FUNCTION flat.claim(p_conf jsonb,p_min integer,p_limit integer)
RETURNS TABLE(job text,apex_name text,dns_line text,host text,ecs text,lease integer,missing6 boolean)
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO flat.zone(apex)
    SELECT DISTINCT c->>0 FROM jsonb_array_elements(p_conf) c
    WHERE NOT EXISTS (SELECT FROM flat.zone WHERE apex=c->>0)
    ON CONFLICT DO NOTHING;

  INSERT INTO flat.route AS r(zone_id,line,target,subnet)
    SELECT z.id,c->>1,c->>2,c->>3 FROM jsonb_array_elements(p_conf) c
    JOIN flat.zone z ON z.apex=c->>0
    LEFT JOIN flat.route old ON old.zone_id=z.id AND old.line=c->>1
    WHERE old.id IS NULL OR (old.lease_ts<=p_min AND
      (old.target,old.subnet) IS DISTINCT FROM (c->>2,c->>3))
    ON CONFLICT(zone_id,line) DO UPDATE
      SET id=DEFAULT,target=excluded.target,subnet=excluded.subnet,
          next_ts=0,lease_ts=0,ok_ts=NULL,attempt=0,err=0,empty6=false
      WHERE r.lease_ts<=p_min AND (r.target,r.subnet) IS DISTINCT FROM (excluded.target,excluded.subnet);

  DELETE FROM flat.route r USING flat.zone z
    WHERE r.zone_id=z.id AND r.lease_ts<=p_min AND NOT EXISTS (
      SELECT FROM jsonb_array_elements(p_conf) c WHERE c->>0=z.apex AND c->>1=r.line);
  DELETE FROM flat.zone z WHERE NOT EXISTS (SELECT FROM flat.route WHERE zone_id=z.id);

  RETURN QUERY
    WITH due AS (
      SELECT r.id,z.apex FROM flat.route r JOIN flat.zone z ON z.id=r.zone_id
      WHERE r.next_ts<=p_min AND r.lease_ts<=p_min AND EXISTS (
        SELECT FROM jsonb_array_elements(p_conf) c
        WHERE (c->>0,c->>1,c->>2,c->>3)=(z.apex,r.line,r.target,r.subnet))
      ORDER BY r.next_ts,r.id LIMIT p_limit FOR UPDATE OF r SKIP LOCKED
    )
    UPDATE flat.route r SET lease_ts=p_min+2 FROM due WHERE r.id=due.id
      RETURNING r.id::text,due.apex,r.line,r.target,r.subnet,r.lease_ts,r.empty6;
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
                         WHEN r.subnet='' THEN 5 WHEN r.line='CN' THEN 2 ELSE 3 END
    FROM jsonb_array_elements(p_result) c
    WHERE r.id=(c->>0)::bigint AND r.lease_ts=(c->>1)::integer AND r.lease_ts>p_min
    RETURNING 1
  ) SELECT count(*) FROM done;
$$;
