CREATE TABLE IF NOT EXISTS site (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  host text NOT NULL UNIQUE,
  manifest bytea CHECK (octet_length(manifest)=32)
);
ALTER TABLE site ADD COLUMN IF NOT EXISTS publishing boolean NOT NULL DEFAULT false;
-- The URL and expected version stay together until the last CDN confirms them.
CREATE TABLE IF NOT EXISTS purge_task (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  site_id bigint NOT NULL REFERENCES site(id),
  path text NOT NULL,
  digest bytea NOT NULL CHECK (octet_length(digest)=32),
  mime text NOT NULL,
  providers smallint[] NOT NULL CHECK (cardinality(providers) BETWEEN 1 AND 3),
  priority boolean NOT NULL DEFAULT false,
  stage smallint NOT NULL DEFAULT 0 CHECK (stage BETWEEN 0 AND 2),
  attempt smallint NOT NULL DEFAULT 0 CHECK (attempt BETWEEN 0 AND 17),
  err smallint NOT NULL DEFAULT 0 CHECK (err BETWEEN 0 AND 5),
  -- A ticket turns the next eligible time into a lease deadline. NULL stops scheduling.
  next_ts bigint DEFAULT 0,
  ticket bigint NOT NULL DEFAULT 0,
  CONSTRAINT purge_schedule CHECK (
    (attempt < 17 AND next_ts IS NOT NULL) OR
    (attempt = 17 AND next_ts IS NULL AND ticket=0 AND err<>0)
  ),
  UNIQUE(site_id,path)
);

CREATE SEQUENCE IF NOT EXISTS purge_ticket_seq CACHE 256;
CREATE INDEX IF NOT EXISTS purge_due ON purge_task
  (site_id,priority DESC,next_ts,id) WHERE next_ts IS NOT NULL;
CREATE INDEX IF NOT EXISTS purge_priority ON purge_task
  (site_id) WHERE priority;

ALTER SEQUENCE purge_task_id_seq CACHE 2048;

-- The service resolves domains from its deployment config, never from queued URLs.
CREATE TABLE IF NOT EXISTS readback_task (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  site_id bigint NOT NULL REFERENCES site(id),
  asset boolean NOT NULL,
  path text NOT NULL CHECK (left(path,1)='/'),
  digest bytea NOT NULL CHECK (octet_length(digest)=32),
  mime text NOT NULL,
  attempt smallint NOT NULL DEFAULT 0 CHECK (attempt BETWEEN 0 AND 3),
  err smallint NOT NULL DEFAULT 0 CHECK (err IN (0,1,2,3,5)),
  next_ts bigint DEFAULT 0,
  ticket bigint NOT NULL DEFAULT 0,
  CHECK ((next_ts IS NULL AND ticket=0 AND err<>0) OR
         (next_ts IS NOT NULL AND attempt<3)),
  UNIQUE(site_id,asset,path)
);
CREATE INDEX IF NOT EXISTS readback_due ON readback_task(site_id,next_ts,id)
  WHERE next_ts IS NOT NULL;

ALTER SEQUENCE readback_task_id_seq CACHE 2048;

DROP FUNCTION IF EXISTS dist_open(text,text);
CREATE FUNCTION dist_open(p_host text,p_hash text)
RETURNS TABLE(site_id text,initial boolean,pending_paths jsonb,recover boolean,pending_reads jsonb)
LANGUAGE plpgsql AS $$
DECLARE s bigint; old_hash bytea;
BEGIN
  INSERT INTO site(host) VALUES(p_host) ON CONFLICT DO NOTHING;
  SELECT id,manifest,publishing INTO STRICT s,old_hash,recover FROM site WHERE host=p_host FOR UPDATE;
  IF NOT recover AND old_hash=decode(p_hash,'hex') THEN
    IF EXISTS (SELECT FROM purge_task t WHERE t.site_id=s) OR
       EXISTS (SELECT FROM readback_task r WHERE r.site_id=s) THEN RETURN NEXT; END IF;
    RETURN;
  END IF;
  SELECT coalesce(jsonb_agg(t.path),'[]'::jsonb) INTO pending_paths
    FROM purge_task t WHERE t.site_id=s;
  SELECT coalesce(jsonb_agg(jsonb_build_array(r.id::text,r.asset,r.path)),'[]'::jsonb)
    INTO pending_reads FROM readback_task r WHERE r.site_id=s;
  -- A partial upload invalidates the page snapshot, even for a rollback.
  IF NOT recover THEN UPDATE site SET publishing=true WHERE id=s; END IF;
  site_id:=s::text;
  initial:=old_hash IS NULL;
  RETURN NEXT;
END $$;

-- Rows share the S3 inventory format [object key, base64 digest, MIME].
CREATE OR REPLACE FUNCTION readback_enqueue(p_site bigint,p_rows jsonb)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO readback_task(site_id,asset,path,digest,mime)
  SELECT p_site,asset,u.path,decode(v->>1,'base64'),v->>2
  FROM (VALUES(true,p_rows->0),(false,p_rows->1)) AS groups(asset,items)
  CROSS JOIN LATERAL jsonb_array_elements(items) v
  CROSS JOIN LATERAL unnest(CASE WHEN NOT asset AND v->>0='index.html'
    THEN ARRAY['/index.html','/'] ELSE ARRAY['/'||(v->>0)] END) u(path)
  ON CONFLICT(site_id,asset,path) DO UPDATE SET id=DEFAULT,
    digest=excluded.digest,mime=excluded.mime,attempt=0,err=0,next_ts=0,ticket=0
  WHERE readback_task.digest<>excluded.digest OR readback_task.mime<>excluded.mime;
  IF FOUND THEN NOTIFY s3dist_purge; END IF;
END $$;

DROP FUNCTION IF EXISTS dist_done(bigint,text,jsonb,jsonb,smallint[],jsonb);
CREATE OR REPLACE FUNCTION dist_done(
  p_site bigint,p_hash text,p_pages jsonb,p_removed jsonb,p_providers smallint[],p_entries jsonb,
  p_reads jsonb DEFAULT '[[],[]]',p_cancel bigint[] DEFAULT '{}'
) RETURNS void LANGUAGE plpgsql AS $$
DECLARE had_live boolean; changed boolean:=false;
BEGIN
  SELECT manifest IS NOT NULL INTO had_live FROM site WHERE id=p_site;
  IF jsonb_array_length(p_removed)>0 THEN
    DELETE FROM purge_task WHERE site_id=p_site
      AND path IN (SELECT jsonb_array_elements_text(p_removed));
    changed:=FOUND;
    DELETE FROM readback_task WHERE site_id=p_site AND NOT asset
      AND path IN (SELECT jsonb_array_elements_text(p_removed));
  END IF;
  IF had_live THEN
    UPDATE purge_task SET priority=false WHERE site_id=p_site AND priority
      AND path NOT IN ('/','/index.html') AND NOT (p_entries ? path);
    changed:=changed OR FOUND;
    UPDATE purge_task SET priority=true WHERE site_id=p_site AND NOT priority
      AND path IN (SELECT jsonb_array_elements_text(p_entries));
    changed:=changed OR FOUND;
    IF jsonb_array_length(p_pages)>0 AND coalesce(cardinality(p_providers),0)>0 THEN
      INSERT INTO purge_task(site_id,path,digest,mime,providers,priority)
      SELECT p_site,urls.path,decode(v->>1,'base64'),v->>2,p_providers,
        (v->>0)='index.html' OR p_entries ? urls.path
      FROM jsonb_array_elements(p_pages) v
      CROSS JOIN LATERAL unnest(CASE WHEN (v->>0)='index.html' THEN ARRAY['/index.html','/']
        ELSE ARRAY['/'||(v->>0)] END) urls(path)
      ON CONFLICT(site_id,path) DO UPDATE SET id=DEFAULT,
        digest=excluded.digest,mime=excluded.mime,providers=excluded.providers,priority=excluded.priority,
        stage=0,next_ts=0,ticket=0,attempt=0,err=0
      WHERE purge_task.digest<>excluded.digest OR purge_task.mime<>excluded.mime;
      changed:=changed OR FOUND;
      -- The previous version may have finished its last probe during upload.
      -- Lock its purge row first, then remove any read it handed off.
      IF EXISTS (SELECT FROM readback_task WHERE site_id=p_site AND NOT asset) THEN
        DELETE FROM readback_task WHERE site_id=p_site AND NOT asset
          AND path=ANY(ARRAY(
            SELECT '/'||(v->>0) FROM jsonb_array_elements(p_pages) v
            UNION ALL SELECT '/' WHERE p_pages @> '[["index.html"]]'::jsonb
          ));
      END IF;
    END IF;
  END IF;
  IF cardinality(p_cancel)>0 THEN
    DELETE FROM readback_task WHERE site_id=p_site AND id=ANY(p_cancel);
  END IF;
  PERFORM readback_enqueue(p_site,p_reads);
  UPDATE site SET manifest=decode(p_hash,'hex'),publishing=false WHERE id=p_site;
  IF changed THEN NOTIFY s3dist_purge; END IF;
END $$;

-- A redirect may only be purged after the same provider verified its destinations.
-- The two root aliases never depend on one another.
CREATE OR REPLACE FUNCTION purge_ready(p_site bigint,p_path text,p_stage smallint,p_kind smallint)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN p_stage<>1 OR p_path NOT IN ('/','/index.html') THEN true
    ELSE NOT EXISTS (SELECT FROM purge_task d WHERE d.site_id=p_site AND d.priority
      AND d.path NOT IN ('/','/index.html') AND p_kind=ANY(d.providers)) END
$$;

-- Keep the path check outside purge_ready. TiDB evaluates SQL
-- functions per candidate, even when their first branch immediately returns.
CREATE OR REPLACE FUNCTION purge_plan(p_hosts jsonb)
RETURNS TABLE(domain text,priority boolean,wait_ms integer)
LANGUAGE sql STABLE AS $$
  SELECT s.host,l.priority,
    greatest(0,least(60000,ceil((q.due-extract(epoch FROM statement_timestamp()))*1000)))::int
  FROM jsonb_array_elements_text(p_hosts) h
  JOIN site s ON s.host=h.value
  CROSS JOIN (VALUES(true),(false)) l(priority)
  CROSS JOIN LATERAL (
    SELECT t.next_ts AS due
    FROM purge_task t WHERE t.site_id=s.id AND t.priority=l.priority AND t.next_ts IS NOT NULL
      AND (t.path NOT IN ('/','/index.html') OR purge_ready(t.site_id,t.path,t.stage,t.providers[1]))
    ORDER BY t.next_ts,t.id LIMIT 1
  ) q ORDER BY l.priority DESC,s.id
$$;

-- One call acknowledges the previous batch and leases the next. No transaction
-- spans an external request. Time is in seconds because edge propagation is short.
-- Stage 0 = origin check, 1 = purge submission, 2 = edge check.
-- Result tuples are [task id, lease ticket, error code]. Zero means success.
-- Code 6 releases unstarted work without counting a failed attempt.
CREATE OR REPLACE FUNCTION purge_step(p_host text,p_results jsonb,p_limit integer,p_priority boolean DEFAULT NULL)
RETURNS TABLE(task text,token text,phase smallint,kind smallint,url_path text,expected text,mime_type text)
LANGUAGE plpgsql AS $$
DECLARE s bigint; stamp bigint := floor(extract(epoch FROM clock_timestamp()));
  ids bigint[]; receipt jsonb;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 0 AND 256 OR p_results IS NULL
    OR jsonb_typeof(p_results)<>'array' OR jsonb_array_length(p_results)>256
    OR octet_length(p_results::text)>65536 THEN RAISE EXCEPTION 'Invalid purge batch'; END IF;
  SELECT id INTO s FROM site WHERE host=p_host;
  IF NOT FOUND THEN RETURN; END IF;
  IF jsonb_array_length(p_results)>0 THEN
    -- Filter by primary key once. Repeating ANY(ids) on both writes can
    -- turn the join back to the locked rows into a quadratic nested loop.
    SELECT array_agg(DISTINCT (v->>0)::bigint),jsonb_object_agg((v->>0)::bigint,v)
      INTO ids,receipt FROM jsonb_array_elements(p_results) v
      WHERE jsonb_array_length(v)=3 AND v->>0 IS NOT NULL AND v->>1 IS NOT NULL
        AND (v->>2)::int BETWEEN 0 AND 6;
    IF cardinality(ids) IS DISTINCT FROM jsonb_array_length(p_results)
      THEN RAISE EXCEPTION 'Invalid purge receipt'; END IF;
    WITH valid AS MATERIALIZED (
      SELECT t.id,t.stage,t.attempt,cardinality(t.providers) AS cnt,(receipt->t.id::text->>2)::smallint AS code
      FROM purge_task t WHERE t.id=ANY(ids) AND t.site_id=s AND t.ticket<>0
        AND t.ticket=(receipt->t.id::text->>1)::bigint AND t.next_ts>stamp
      ORDER BY t.id FOR UPDATE OF t
    ), finished AS (
      DELETE FROM purge_task t USING valid v WHERE t.id=v.id
        AND v.code=0 AND v.stage=2 AND v.cnt=1
      RETURNING t.site_id,t.path,t.digest,t.mime
    ), promoted AS (
      -- Move only verified URLs into the GET queue. Never scan blocked paths.
      INSERT INTO readback_task(site_id,asset,path,digest,mime)
      SELECT f.site_id,false,f.path,f.digest,f.mime FROM finished f
      ON CONFLICT(site_id,asset,path) DO UPDATE SET id=DEFAULT,
        digest=excluded.digest,mime=excluded.mime,attempt=0,err=0,next_ts=0,ticket=0
      WHERE readback_task.digest<>excluded.digest OR readback_task.mime<>excluded.mime
    )
    -- A successful submission is not evidence that the edge has the new content.
    UPDATE purge_task t SET
      stage=CASE WHEN v.code=0 THEN CASE WHEN v.stage=1 THEN 2 ELSE 1 END
                 WHEN v.stage=2 AND v.code=1 AND v.attempt BETWEEN 3 AND 15 THEN 1
                 ELSE v.stage END,
      providers=CASE WHEN v.code=0 AND v.stage=2 THEN t.providers[2:v.cnt] ELSE t.providers END,
      ticket=0,
      err=CASE WHEN v.code=0 AND v.stage=2 THEN 0 WHEN v.code BETWEEN 1 AND 5 THEN v.code ELSE t.err END,
      attempt=CASE WHEN v.code=0 AND v.stage=2 THEN 0 WHEN v.code BETWEEN 1 AND 5 THEN v.attempt+1 ELSE v.attempt END,
      next_ts=stamp+CASE WHEN v.code=6 THEN 1
                         WHEN v.code=0 THEN CASE WHEN v.stage=1 THEN 5 ELSE 0 END
                         WHEN v.attempt<16 THEN 5 << v.attempt END
    FROM valid v WHERE t.id=v.id AND NOT (v.code=0 AND v.stage=2 AND v.cnt=1);
  END IF;
  IF p_limit=0 THEN RETURN; END IF;
  RETURN QUERY WITH due AS (
    SELECT t.id FROM purge_task t WHERE t.site_id=s
      AND (p_priority IS NULL OR t.priority=p_priority)
      AND (t.path NOT IN ('/','/index.html') OR purge_ready(t.site_id,t.path,t.stage,t.providers[1]))
      AND t.next_ts IS NOT NULL AND t.next_ts<=stamp
    ORDER BY t.priority DESC,t.next_ts,t.id
    LIMIT p_limit FOR UPDATE SKIP LOCKED
  )
  UPDATE purge_task t SET next_ts=stamp+90,ticket=nextval('purge_ticket_seq')
  FROM due WHERE t.id=due.id
  RETURNING t.id::text,t.ticket::text,t.stage,t.providers[1],t.path,encode(t.digest,'base64'),t.mime;
END $$;

-- Snapshot before the provider call. Only unleased submissions need bulk receipts.
DROP FUNCTION IF EXISTS purge_scope(jsonb,smallint);
CREATE FUNCTION purge_scope(p_hosts jsonb,p_kind smallint)
RETURNS TABLE(task text,token text) LANGUAGE sql STABLE AS $$
  SELECT t.id::text,nullif(t.ticket,0)::text
  FROM purge_task t
  WHERE t.site_id=ANY(ARRAY(
      SELECT s.id FROM site s JOIN jsonb_array_elements_text(p_hosts) h ON s.host=h.value
    ))
    AND t.stage=1 AND t.providers[1]=p_kind AND t.next_ts IS NOT NULL
    AND CASE WHEN t.path IN ('/','/index.html') THEN purge_ready(t.site_id,t.path,t.stage,p_kind) ELSE true END
$$;

DROP FUNCTION IF EXISTS purge_cover(smallint,bigint[]);
CREATE FUNCTION purge_cover(p_kind smallint,p_ids bigint[])
RETURNS void LANGUAGE sql AS $$
  UPDATE purge_task SET stage=2,next_ts=floor(extract(epoch FROM statement_timestamp()))::bigint+5
  WHERE stage=1 AND providers[1]=p_kind AND ticket=0 AND next_ts IS NOT NULL
    AND id=ANY(p_ids)
    AND CASE WHEN path IN ('/','/index.html') THEN purge_ready(site_id,path,stage,providers[1]) ELSE true END
$$;

-- An expired lease or a superseded content version cannot acknowledge new work.
CREATE OR REPLACE FUNCTION readback_step(p_host text,p_results jsonb,p_limit integer)
RETURNS TABLE(task text,token text,is_asset boolean,url_path text,expected text,mime_type text)
LANGUAGE plpgsql AS $$
DECLARE s bigint; stamp bigint := floor(extract(epoch FROM clock_timestamp()));
  ids bigint[]; receipt jsonb;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 0 AND 96 OR p_results IS NULL
     OR jsonb_typeof(p_results)<>'array' OR jsonb_array_length(p_results)>96
     OR octet_length(p_results::text)>65536 THEN RAISE EXCEPTION 'Invalid readback batch'; END IF;
  SELECT id INTO s FROM site WHERE host=p_host;
  IF NOT FOUND THEN RETURN; END IF;
  IF jsonb_array_length(p_results)>0 THEN
    SELECT array_agg(DISTINCT (v->>0)::bigint),jsonb_object_agg((v->>0)::bigint,v)
      INTO ids,receipt FROM jsonb_array_elements(p_results) v
      WHERE jsonb_array_length(v)=3 AND v->>0 IS NOT NULL AND v->>1 IS NOT NULL
        AND (v->>2)::int IN (0,1,2,3,5,6);
    IF cardinality(ids) IS DISTINCT FROM jsonb_array_length(p_results)
      THEN RAISE EXCEPTION 'Invalid readback receipt'; END IF;
    WITH valid AS MATERIALIZED (
      SELECT t.id,(receipt->t.id::text->>2)::smallint AS code
      FROM readback_task t WHERE t.id=ANY(ids) AND t.site_id=s AND t.ticket<>0
        AND t.ticket=(receipt->t.id::text->>1)::bigint AND t.next_ts>stamp
      ORDER BY t.id FOR UPDATE OF t
    ), finished AS (
      DELETE FROM readback_task t USING valid v WHERE t.id=v.id AND v.code=0
    )
    UPDATE readback_task t SET ticket=0,
      attempt=CASE WHEN v.code=6 THEN t.attempt ELSE t.attempt+1 END,
      err=CASE WHEN v.code=6 THEN t.err ELSE v.code END,
      next_ts=CASE WHEN v.code=6 THEN stamp+1
                   WHEN v.code=3 OR t.attempt>=2 THEN NULL
                   WHEN t.attempt=0 THEN stamp+2 ELSE stamp+5 END
    FROM valid v WHERE t.id=v.id AND v.code<>0;
  END IF;
  IF p_limit=0 THEN RETURN; END IF;
  RETURN QUERY WITH due AS (
    SELECT r.id FROM readback_task r WHERE r.site_id=s AND r.next_ts<=stamp
    ORDER BY r.next_ts,r.id LIMIT p_limit FOR UPDATE OF r SKIP LOCKED
  )
  UPDATE readback_task t SET next_ts=stamp+90,ticket=nextval('purge_ticket_seq')
  FROM due WHERE t.id=due.id
  RETURNING t.id::text,t.ticket::text,t.asset,t.path,encode(t.digest,'base64'),t.mime;
END $$;
