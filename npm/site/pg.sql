CREATE TABLE IF NOT EXISTS site (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  host text NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS bucket (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  endpoint text NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS object (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  bucket_id bigint NOT NULL REFERENCES bucket(id),
  key text COLLATE "C" NOT NULL CHECK (key <> ''),
  digest bytea CHECK (octet_length(digest)=32),
  unused_since_ts integer,
  UNIQUE(bucket_id,key)
);
CREATE INDEX IF NOT EXISTS object_due ON object(bucket_id,unused_since_ts,id) WHERE unused_since_ts IS NOT NULL;
CREATE TABLE IF NOT EXISTS release (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  site_id bigint NOT NULL REFERENCES site(id),
  asset_bucket_id bigint NOT NULL REFERENCES bucket(id),
  page_bucket_id bigint NOT NULL REFERENCES bucket(id),
  CHECK (asset_bucket_id<>page_bucket_id),
  file_count integer NOT NULL DEFAULT 0 CHECK (file_count>=0),
  parts bytea,
  manifest bytea NOT NULL CHECK (octet_length(manifest)=32),
  active boolean NOT NULL DEFAULT false,
  ticket bigint NOT NULL DEFAULT 0,
  lease_ts bigint NOT NULL DEFAULT 0,
  CHECK (NOT active OR (parts IS NOT NULL AND octet_length(parts)=8192)),
  UNIQUE(site_id,active)
);
CREATE TABLE IF NOT EXISTS release_file (
  release_id bigint NOT NULL REFERENCES release(id),
  object_id bigint NOT NULL REFERENCES object(id),
  digest bytea NOT NULL CHECK (octet_length(digest)=32),
  mime text NOT NULL,
  asset boolean NOT NULL,
  removed boolean NOT NULL DEFAULT false,
  PRIMARY KEY(release_id,object_id)
);
CREATE INDEX IF NOT EXISTS release_digest ON release_file(release_id,digest,object_id);
CREATE INDEX IF NOT EXISTS object_refs ON release_file(object_id,release_id);
-- The URL and expected version stay together until the last CDN confirms them.
CREATE TABLE IF NOT EXISTS purge_task (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  site_id bigint NOT NULL REFERENCES site(id),
  object_id bigint NOT NULL REFERENCES object(id),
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
CREATE INDEX IF NOT EXISTS purge_object ON purge_task(object_id);
CREATE TABLE IF NOT EXISTS gc_task (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  object_id bigint NOT NULL UNIQUE REFERENCES object(id),
  next_ts integer NOT NULL DEFAULT 0,
  lease_ts integer NOT NULL DEFAULT 0
);


ALTER SEQUENCE object_id_seq CACHE 2048;
ALTER SEQUENCE purge_task_id_seq CACHE 2048;
ALTER SEQUENCE gc_task_id_seq CACHE 2048;

-- Both a commit and an interrupted asset build can touch a large delta.
CREATE OR REPLACE FUNCTION dist_scan_limit(p_changes bigint)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('tidbcloud.dml_table_scan_max_rows',true) IS NOT NULL THEN
    PERFORM set_config('tidbcloud.dml_table_scan_max_rows',greatest(150000,p_changes*12)::text,true);
  END IF;
END $$;

-- A draft holds only changes to the live set. Never copy the entire live release.
CREATE OR REPLACE FUNCTION dist_open(p_host text,p_hash text,p_assets text,p_pages text,p_boot text)
RETURNS TABLE(draft text,assets text,pages text,live text,token text,bootstrap boolean,previous bytea)
LANGUAGE plpgsql AS $$
DECLARE s bigint; old_hash bytea; pending bytea; hash bytea:=decode(p_hash,'hex'); r bigint;
  busy bigint; staged bigint; mutable boolean; retired bigint[];
  asset_id bigint; page_id bigint; old_asset bigint; old_page bigint;
BEGIN
  IF p_assets=p_pages THEN RAISE EXCEPTION 'Separate asset and page buckets required'; END IF;
  -- Serialize publishers without blocking foreign keys from the finishing release.
  SELECT id INTO s FROM site WHERE host=p_host FOR NO KEY UPDATE;
  IF s IS NULL THEN
    INSERT INTO site(host) VALUES(p_host) ON CONFLICT DO NOTHING;
    SELECT id INTO STRICT s FROM site WHERE host=p_host FOR NO KEY UPDATE;
  END IF;
  -- Wait for any in-flight commit before reading the active manifest.
  SELECT id,manifest,lease_ts INTO r,pending,busy FROM release WHERE site_id=s AND NOT active FOR UPDATE;
  IF busy>extract(epoch FROM clock_timestamp()) THEN RAISE EXCEPTION 'Publication already running'; END IF;
  SELECT id::text,manifest,asset_bucket_id,page_bucket_id,parts
    INTO live,old_hash,old_asset,old_page,previous FROM release WHERE site_id=s AND active;
  IF pending<>hash THEN
    -- Immutable uploads cannot replace a live page. Once page writes are
    -- possible, even a missing receipt requires resuming the exact build.
    SELECT count(*),bool_or(NOT asset AND NOT removed) INTO staged,mutable
      FROM release_file WHERE release_id=r;
    IF mutable THEN RAISE EXCEPTION 'Resume the incomplete release first'; END IF;
    IF staged>0 THEN
      PERFORM dist_scan_limit(staged);
      -- Serialize with other sites publishing or retiring the same assets.
      PERFORM o.id FROM object o JOIN release_file f ON f.object_id=o.id
        WHERE f.release_id=r AND NOT f.removed ORDER BY o.id FOR UPDATE OF o;
      SELECT array_agg(f.object_id) INTO retired FROM release_file f
        LEFT JOIN release_file ref ON ref.object_id=f.object_id AND ref.release_id<>r AND NOT ref.removed
        WHERE f.release_id=r AND NOT f.removed AND ref.object_id IS NULL;
      UPDATE object SET unused_since_ts=floor(extract(epoch FROM statement_timestamp())/60)::int
        WHERE id=ANY(retired) AND unused_since_ts IS NULL;
      DELETE FROM release_file WHERE release_id=r;
    END IF;
    DELETE FROM release WHERE id=r;
    r:=NULL;
  END IF;
  IF r IS NULL AND old_hash=hash THEN
    PERFORM 1 FROM purge_task WHERE site_id=s LIMIT 1;
    IF FOUND THEN previous:=NULL; RETURN NEXT; END IF;
    RETURN;
  END IF;
  INSERT INTO bucket(endpoint) SELECT value FROM (VALUES(p_assets),(p_pages)) t(value)
    WHERE NOT EXISTS (SELECT FROM bucket b WHERE b.endpoint=value)
    ORDER BY value ON CONFLICT DO NOTHING;
  SELECT id INTO STRICT asset_id FROM bucket WHERE endpoint=p_assets;
  SELECT id INTO STRICT page_id FROM bucket WHERE endpoint=p_pages;
  IF old_asset<>asset_id OR old_page<>page_id THEN
    RAISE EXCEPTION 'Migrate the active manifest before changing buckets';
  END IF;
  IF r IS NULL THEN
    INSERT INTO release(site_id,manifest,asset_bucket_id,page_bucket_id,ticket,lease_ts)
      VALUES(s,hash,asset_id,page_id,1,floor(extract(epoch FROM clock_timestamp()))::bigint+300)
      RETURNING id,ticket::text INTO r,token;
  ELSE
    UPDATE release SET ticket=ticket+1,lease_ts=floor(extract(epoch FROM clock_timestamp()))::bigint+300
      WHERE id=r AND asset_bucket_id=asset_id AND page_bucket_id=page_id
      RETURNING ticket::text INTO token;
    IF NOT FOUND THEN RAISE EXCEPTION 'Draft bucket mismatch'; END IF;
  END IF;
  SELECT NOT EXISTS (SELECT FROM object WHERE bucket_id=page_id AND key=p_boot AND digest IS NOT NULL)
    INTO bootstrap;
  draft:=r::text;
  assets:=asset_id::text;
  pages:=page_id::text;
  RETURN NEXT;
END $$;

-- Bound both sides of the join to the acknowledged batch.
CREATE OR REPLACE FUNCTION dist_uploaded(p_draft bigint,p_ids jsonb,p_ticket bigint)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE ids bigint[]; n integer;
BEGIN
  PERFORM id FROM release WHERE id=p_draft AND ticket=p_ticket AND NOT active FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Stale release'; END IF;
  -- One write and one prefetched batch, plus the two deferred entry points.
  IF jsonb_array_length(p_ids)>2050 THEN RAISE EXCEPTION 'Invalid receipt batch'; END IF;
  SELECT array_agg(v::bigint) INTO ids FROM jsonb_array_elements_text(p_ids) v;
  -- Keep the retirement marker until the manifest and cache tasks commit.
  UPDATE object o SET digest=f.digest
    FROM release_file f
    WHERE f.release_id=p_draft AND NOT f.removed AND o.id=f.object_id
      AND o.id=ANY(ids) AND f.object_id=ANY(ids);
  GET DIAGNOSTICS n=ROW_COUNT;
  IF n<>jsonb_array_length(p_ids) THEN RAISE EXCEPTION 'Incomplete acknowledgement'; END IF;
END $$;

-- Each call acknowledges a completed upload batch and stages only the delta.
CREATE OR REPLACE FUNCTION dist_stream(
  p_draft bigint,p_bucket bigint,p_asset boolean,p_rows jsonb,p_removed jsonb,p_ack jsonb,p_ticket bigint
) RETURNS TABLE(path text,oid_text text,resume boolean)
LANGUAGE plpgsql AS $$
DECLARE s bigint; batch jsonb; keys text[]; added jsonb; n integer; ids bigint[];
BEGIN
  IF jsonb_array_length(p_rows)>1024 OR jsonb_array_length(p_removed)>1024
    OR octet_length(p_rows::text)>327680
    THEN RAISE EXCEPTION 'Invalid stream batch'; END IF;
  UPDATE release SET lease_ts=floor(extract(epoch FROM clock_timestamp()))::bigint+300
    WHERE id=p_draft AND ticket=p_ticket AND NOT active
      AND p_bucket=CASE WHEN p_asset THEN asset_bucket_id ELSE page_bucket_id END
    RETURNING site_id INTO s;
  IF NOT FOUND THEN RAISE EXCEPTION 'Stale release'; END IF;
  IF jsonb_array_length(p_ack)>0 THEN
    PERFORM dist_scan_limit(jsonb_array_length(p_ack));
    PERFORM dist_uploaded(p_draft,p_ack,p_ticket);
  END IF;
  IF jsonb_array_length(p_removed)>0 THEN
    SELECT array_agg(v::bigint) INTO ids FROM jsonb_array_elements_text(p_removed) v;
    INSERT INTO release_file(release_id,object_id,digest,mime,asset,removed)
      SELECT p_draft,f.object_id,f.digest,f.mime,f.asset,true FROM release_file f
      WHERE f.release_id=(SELECT id FROM release WHERE site_id=s AND active)
        AND f.asset=p_asset AND f.object_id=ANY(ids)
      ON CONFLICT(release_id,object_id) DO NOTHING;
  END IF;
  IF jsonb_array_length(p_rows)=0 THEN RETURN; END IF;
  PERFORM id FROM bucket WHERE id=p_bucket FOR UPDATE;
  SELECT jsonb_object_agg(v->>0,v),array_agg(v->>0) INTO batch,keys
    FROM jsonb_array_elements(p_rows) v;
  WITH fresh AS (
    INSERT INTO object(bucket_id,key)
      SELECT p_bucket,v.key FROM jsonb_each(batch) v ON CONFLICT DO NOTHING
      RETURNING key,id
  ) SELECT jsonb_object_agg(key,id::text),count(*) INTO added,n FROM fresh;
  -- New keys cannot have live references or GC leases.
  IF n=cardinality(keys) THEN
    INSERT INTO release_file(release_id,object_id,digest,mime,asset)
      SELECT p_draft,(added->>v.key)::bigint,decode(v.value->>1,'base64'),v.value->>2,p_asset
      FROM jsonb_each(batch) v;
    RETURN QUERY SELECT v.key,v.value,false FROM jsonb_each_text(added) v;
    RETURN;
  END IF;
  -- Joining jsonb_each to the key index scans the entire bucket on TiDB.
  -- Lock the bounded key set once, then use primary keys for the remaining work.
  SELECT array_agg(locked.id) INTO ids FROM (
    SELECT o.id FROM object o WHERE o.bucket_id=p_bucket AND o.key=ANY(keys)
    ORDER BY o.id FOR UPDATE
  ) locked;
  PERFORM 1 FROM object o
    LEFT JOIN gc_task g ON g.object_id=o.id
    LEFT JOIN release_file f ON f.object_id=o.id
    LEFT JOIN release x ON x.id=f.release_id
    WHERE o.id=ANY(ids) AND (g.id IS NOT NULL
      OR (p_asset AND o.digest<>decode(batch->o.key->>1,'base64'))
      OR (x.site_id<>s AND (NOT p_asset OR NOT f.asset OR f.digest<>decode(batch->o.key->>1,'base64')))
      OR (x.id=p_draft AND (f.removed OR f.digest<>decode(batch->o.key->>1,'base64'))))
    LIMIT 1;
  IF FOUND THEN RAISE EXCEPTION 'Object conflict or pending deletion'; END IF;
  -- Only rows already present in this draft can have lost their PUT receipts.
  RETURN QUERY WITH target AS MATERIALIZED (
    SELECT o.id,o.key,o.digest,decode(batch->o.key->>1,'base64') AS expected,batch->o.key->>2 AS mime
    FROM object o WHERE o.id=ANY(ids)
  ), staged AS (
    INSERT INTO release_file(release_id,object_id,digest,mime,asset)
      SELECT p_draft,id,expected,mime,p_asset FROM target
      ON CONFLICT(release_id,object_id) DO NOTHING RETURNING object_id
  ) SELECT t.key,t.id::text,u.object_id IS NULL FROM target t
    LEFT JOIN staged u ON u.object_id=t.id WHERE t.digest IS DISTINCT FROM t.expected;
END $$;

-- The final acknowledgement, queue insertion and release switch are atomic.
CREATE OR REPLACE FUNCTION dist_finish(
  p_draft bigint,p_changes integer,p_size integer,p_ack jsonb,p_providers jsonb,p_parts bytea,
  p_entries jsonb,p_ticket bigint
) RETURNS void LANGUAGE plpgsql AS $$
DECLARE s bigint; a bigint; h bytea; chain smallint[]; changed boolean; ids bigint[];
  previous_count integer; replaced integer; kept integer;
BEGIN
  IF jsonb_array_length(p_entries)>512 OR octet_length(p_entries::text)>65536
    OR jsonb_array_length(p_providers)>16 THEN RAISE EXCEPTION 'Invalid release batch'; END IF;
  PERFORM dist_scan_limit(p_changes);
  SELECT site_id,manifest INTO STRICT s,h FROM release WHERE id=p_draft AND ticket=p_ticket AND NOT active FOR UPDATE;
  SELECT id,file_count INTO a,previous_count FROM release WHERE site_id=s AND active FOR UPDATE;
  IF jsonb_array_length(p_ack)>0 THEN PERFORM dist_uploaded(p_draft,p_ack,p_ticket); END IF;
  PERFORM 1 FROM release_file f JOIN object o ON o.id=f.object_id
    WHERE f.release_id=p_draft AND NOT f.removed AND o.digest IS DISTINCT FROM f.digest LIMIT 1;
  IF FOUND OR p_changes<=0 OR (SELECT count(*) FROM release_file WHERE release_id=p_draft)<>p_changes
    THEN RAISE EXCEPTION 'Release not ready'; END IF;
  IF a IS NOT NULL THEN
    -- Cloudflare is the upstream for EdgeOne. Keep independent URL progress.
    SELECT array_agg(k ORDER BY k=2 DESC,k DESC) INTO chain
      FROM (SELECT DISTINCT value::smallint AS k FROM jsonb_array_elements_text(p_providers)) p;
    IF NOT coalesce(chain <@ ARRAY[1,2,3]::smallint[],true) THEN
      RAISE EXCEPTION 'Unknown CDN';
    END IF;
    SELECT array_agg(object_id) INTO ids FROM release_file WHERE release_id=p_draft AND removed;
    changed:=false;
    IF ids IS NOT NULL THEN
      DELETE FROM purge_task WHERE site_id=s AND object_id=ANY(ids);
      changed:=FOUND;
    END IF;
    -- Carry over unfinished landing pages when a newer release changes the redirect.
    UPDATE purge_task SET priority=false WHERE site_id=s AND priority
      AND path NOT IN ('/','/index.html') AND NOT (p_entries ? path);
    changed:=changed OR FOUND;
    UPDATE purge_task SET priority=true WHERE site_id=s AND NOT priority
      AND path IN (SELECT jsonb_array_elements_text(p_entries));
    changed:=changed OR FOUND;
    INSERT INTO purge_task(site_id,object_id,path,digest,mime,providers,priority)
      SELECT s,o.id,urls.path,f.digest,f.mime,chain,o.key='index.html' OR p_entries ? urls.path
      FROM release_file f JOIN object o ON o.id=f.object_id
      LEFT JOIN release_file previous ON previous.release_id=a AND previous.object_id=f.object_id
      CROSS JOIN LATERAL unnest(CASE WHEN o.key='index.html' THEN ARRAY['/index.html','/']
        ELSE ARRAY['/'||o.key] END) urls(path)
      WHERE chain IS NOT NULL AND f.release_id=p_draft AND NOT f.removed AND NOT f.asset
        AND (previous.object_id IS NOT NULL OR o.unused_since_ts IS NOT NULL OR p_entries ? urls.path)
        AND (previous.digest IS DISTINCT FROM f.digest OR previous.mime IS DISTINCT FROM f.mime)
      ON CONFLICT(site_id,path) DO UPDATE SET id=DEFAULT,object_id=excluded.object_id,
        digest=excluded.digest,mime=excluded.mime,providers=excluded.providers,priority=excluded.priority,
        stage=0,next_ts=0,ticket=0,attempt=0,err=0;
    -- One commit notification per release. No URL or credentials on the channel.
    IF changed OR FOUND THEN NOTIFY s3dist_purge; END IF;
  END IF;
  SELECT array_agg(o.id) INTO ids FROM release_file d JOIN object o ON o.id=d.object_id
    WHERE d.release_id=p_draft AND NOT d.removed AND o.unused_since_ts IS NOT NULL;
  IF ids IS NOT NULL THEN
    UPDATE object SET unused_since_ts=NULL WHERE id=ANY(ids);
  END IF;
  IF a IS NULL THEN
    IF p_changes<>p_size
      THEN RAISE EXCEPTION 'Incomplete initial release'; END IF;
    UPDATE release SET active=true,lease_ts=0,file_count=p_size,parts=p_parts WHERE id=p_draft;
    RETURN;
  END IF;
  -- Serialize concurrent retirements of the same shared resource.
  PERFORM o.id FROM object o JOIN release_file d ON d.object_id=o.id
    WHERE d.release_id=p_draft AND d.removed ORDER BY o.id FOR UPDATE OF o;
  -- Use the indexed delta as a set, including when a large release retires.
  SELECT array_agg(object_id) INTO ids FROM release_file WHERE release_id=p_draft;
  DELETE FROM release_file WHERE release_id=a AND object_id=ANY(ids);
  GET DIAGNOSTICS replaced=ROW_COUNT;
  SELECT array_agg(d.object_id) INTO ids FROM release_file d
    LEFT JOIN release_file ref ON ref.object_id=d.object_id AND NOT ref.removed
    WHERE d.release_id=p_draft AND d.removed AND ref.object_id IS NULL;
  IF ids IS NOT NULL THEN
    UPDATE object SET unused_since_ts=floor(extract(epoch FROM statement_timestamp())/60)::int WHERE id=ANY(ids);
  END IF;
  DELETE FROM release_file WHERE release_id=p_draft AND removed;
  UPDATE release_file SET release_id=a WHERE release_id=p_draft;
  GET DIAGNOSTICS kept=ROW_COUNT;
  IF previous_count-replaced+kept<>p_size
    THEN RAISE EXCEPTION 'Incomplete manifest'; END IF;
  UPDATE release SET manifest=h,file_count=p_size,parts=p_parts WHERE id=a;
  DELETE FROM release WHERE id=p_draft;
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
CREATE OR REPLACE FUNCTION purge_scope(p_hosts jsonb,p_kind smallint)
RETURNS TABLE(task text,ready boolean) LANGUAGE sql STABLE AS $$
  SELECT t.id::text,t.ticket=0
  FROM purge_task t JOIN site s ON s.id=t.site_id
  WHERE s.host IN (SELECT jsonb_array_elements_text(p_hosts))
    AND t.stage=1 AND t.providers[1]=p_kind AND t.next_ts IS NOT NULL
    AND (t.path NOT IN ('/','/index.html') OR purge_ready(t.site_id,t.path,t.stage,p_kind))
$$;

CREATE OR REPLACE FUNCTION purge_cover(p_kind smallint,p_ids bigint[])
RETURNS TABLE(task text) LANGUAGE sql AS $$
  UPDATE purge_task SET stage=2,next_ts=floor(extract(epoch FROM statement_timestamp()))::bigint+5
  WHERE stage=1 AND providers[1]=p_kind AND ticket=0 AND next_ts IS NOT NULL
    AND id=ANY(p_ids)
    AND (path NOT IN ('/','/index.html') OR purge_ready(site_id,path,stage,providers[1]))
  RETURNING id::text
$$;

-- The task row fences dist_stream until absence has been verified at the origin.
CREATE OR REPLACE FUNCTION dist_gc_step(p_endpoint text,p_before integer,p_ack jsonb,p_limit integer)
RETURNS TABLE(ticket text,path text,expected text)
LANGUAGE plpgsql AS $$
DECLARE b bigint; stamp integer; ids bigint[]; receipts bigint[];
BEGIN
  IF p_limit NOT BETWEEN 0 AND 64 OR jsonb_array_length(p_ack)>64
    THEN RAISE EXCEPTION 'Invalid GC batch'; END IF;
  SELECT id INTO STRICT b FROM bucket WHERE endpoint=p_endpoint;
  stamp:=floor(extract(epoch FROM statement_timestamp())/60)::integer;
  IF jsonb_array_length(p_ack)>0 THEN
    SELECT array_agg(v::bigint) INTO receipts FROM jsonb_array_elements_text(p_ack) v;
    SELECT array_agg(g.object_id) INTO ids FROM gc_task g WHERE g.id=ANY(receipts);
    PERFORM id FROM object WHERE id=ANY(ids) ORDER BY id FOR UPDATE;
    SELECT array_agg(o.id) INTO ids FROM gc_task g JOIN object o ON o.id=g.object_id
      WHERE g.id=ANY(receipts) AND o.bucket_id=b AND g.lease_ts>stamp
        AND o.unused_since_ts<=p_before AND NOT EXISTS (SELECT FROM release_file WHERE object_id=o.id)
        AND NOT EXISTS (SELECT FROM purge_task WHERE object_id=o.id);
    IF cardinality(ids) IS DISTINCT FROM cardinality(receipts) THEN RAISE EXCEPTION 'Stale GC receipt'; END IF;
    DELETE FROM gc_task WHERE id=ANY(receipts);
    DELETE FROM object WHERE id=ANY(ids);
  END IF;
  IF p_limit=0 THEN RETURN; END IF;

  SELECT array_agg(q.id) INTO ids FROM (
    SELECT o.id FROM object o
    LEFT JOIN gc_task g ON g.object_id=o.id
    -- Match the partial index predicate explicitly for TiDB.
    WHERE o.bucket_id=b AND o.unused_since_ts IS NOT NULL AND o.unused_since_ts<=p_before
      AND (g.id IS NULL OR (g.lease_ts<=stamp AND g.next_ts<=stamp))
      AND NOT EXISTS (SELECT FROM release_file WHERE object_id=o.id)
      AND NOT EXISTS (SELECT FROM purge_task WHERE object_id=o.id)
    ORDER BY o.unused_since_ts,o.id LIMIT p_limit FOR UPDATE OF o SKIP LOCKED
  ) q;
  IF ids IS NULL THEN RETURN; END IF;
  -- Recheck after taking the same object locks as a publisher.
  RETURN QUERY WITH claimed AS (
  INSERT INTO gc_task(object_id,lease_ts,next_ts)
    SELECT o.id,stamp+10,stamp+15 FROM object o
    WHERE o.id=ANY(ids) AND o.unused_since_ts<=p_before
      AND NOT EXISTS (SELECT FROM release_file WHERE object_id=o.id)
      AND NOT EXISTS (SELECT FROM purge_task WHERE object_id=o.id)
    ON CONFLICT(object_id) DO UPDATE SET id=DEFAULT,lease_ts=excluded.lease_ts,next_ts=excluded.next_ts
      WHERE gc_task.lease_ts<=stamp AND gc_task.next_ts<=stamp
    RETURNING id,object_id
  ) SELECT g.id::text,o.key,encode(o.digest,'base64') FROM claimed g JOIN object o ON o.id=g.object_id;
END $$;
