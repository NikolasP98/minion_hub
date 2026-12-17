-- Meta spec 206: give finished job payloads their space back. Expand-only.
--
-- A published page's `completion` and a received batch's `result` were immutable
-- (20260909090500). This adds exactly two retention transitions, both allowed only
-- under the session label app.job_effect_retention = 'v1':
--   * page: completion -> {"retained": true}, nothing else changes, once the page's
--     job is done/failed/cancelled and ended at least 30 days ago;
--   * batch: received -> pruned (result NULL), once its dispatch job ended at least
--     30 days ago AND every unit in it belongs to a head that has moved to a newer
--     revision. Revisions are random UUIDs that never come back, so no future page can
--     require such a unit; a batch with any current unit keeps its vectors for reuse
--     (projectedValues reads them across jobs).
-- Code that predates this never sets the label and never writes 'pruned', so every
-- write it makes is judged exactly as before. Labels are trusted-service labels, not
-- authentication (see 20260909090500).

-- A job ended at least 30 days ago. A cancelled job has no finished_at: its last update counts.
CREATE FUNCTION public.job_effect_retention_job_ended(tenant text, job text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.bg_jobs j
    WHERE j.tenant_id=tenant AND j.id=job AND j.status IN ('done','failed','cancelled')
      AND coalesce(j.finished_at,j.updated_at)
        <= floor(extract(epoch FROM clock_timestamp()-interval '30 days')*1000));
$$;

CREATE OR REPLACE FUNCTION public.job_effect_pages_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE source jsonb; head public.job_effects%ROWTYPE; total integer := 0; unit_id text;
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'page receipts cannot be deleted' USING ERRCODE='23514'; END IF;
  -- Spec 206 retention: the only update allowed under the label.
  IF TG_OP='UPDATE' AND current_setting('app.job_effect_retention',true)='v1' THEN
    IF (to_jsonb(NEW)-ARRAY['completion','updated_at']) IS DISTINCT FROM
      (to_jsonb(OLD)-ARRAY['completion','updated_at']) OR OLD.state<>'published'
      OR NEW.completion IS DISTINCT FROM '{"retained":true}'::jsonb
      OR NOT public.job_effect_retention_job_ended(OLD.tenant_id,OLD.job_id) THEN
      RAISE EXCEPTION 'page retention denied' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  PERFORM public.job_effect_page_actor(NEW.tenant_id,NEW.job_id,NULL,NULL,NULL);
  IF TG_OP='INSERT' THEN
    IF NEW.state<>'bound' OR NEW.completion IS NOT NULL THEN RAISE EXCEPTION 'page must begin bound' USING ERRCODE='23514'; END IF;
  ELSE
    IF (to_jsonb(NEW)-ARRAY['state','completion','updated_at']) IS DISTINCT FROM
      (to_jsonb(OLD)-ARRAY['state','completion','updated_at']) OR OLD.state<>'bound' OR NEW.state<>'published' THEN
      RAISE EXCEPTION 'page descriptor and publication are immutable' USING ERRCODE='23514';
    END IF;
  END IF;
  IF NEW.descriptor->>'version' IS DISTINCT FROM '1' OR NEW.descriptor->>'pageKey' IS DISTINCT FROM NEW.page_key
    OR jsonb_typeof(NEW.descriptor->'sources') IS DISTINCT FROM 'array'
    OR coalesce(NEW.descriptor->>'mode','') NOT IN ('embedded','disabled','qdrant') THEN
    RAISE EXCEPTION 'invalid page descriptor' USING ERRCODE='23514'; END IF;
  IF jsonb_array_length(NEW.descriptor->'sources')>64 THEN RAISE EXCEPTION 'page source capacity' USING ERRCODE='23514'; END IF;
  FOR source IN SELECT jsonb_array_elements(NEW.descriptor->'sources') LOOP
    IF jsonb_typeof(source->'chunks') IS DISTINCT FROM 'array' OR jsonb_typeof(source->'unitIds') IS DISTINCT FROM 'array'
      OR jsonb_typeof(source->'requiredChunkKeys') IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'invalid page source descriptor' USING ERRCODE='23514'; END IF;
    total := total+jsonb_array_length(source->'chunks');
    IF total>256 OR jsonb_array_length(source->'unitIds')<>jsonb_array_length(source->'requiredChunkKeys')
      OR jsonb_array_length(source->'unitIds')>jsonb_array_length(source->'chunks') THEN
      RAISE EXCEPTION 'invalid page canonical membership' USING ERRCODE='23514'; END IF;
    SELECT * INTO head FROM public.job_effects WHERE tenant_id=NEW.tenant_id AND id=source->>'sourceKey' AND kind='head' FOR UPDATE NOWAIT;
    IF NOT FOUND OR head.state<>'active' OR head.revision::text IS DISTINCT FROM source#>>'{request,revision}'
      OR head.source_hash IS DISTINCT FROM source#>>'{request,sourceHash}' OR head.family IS DISTINCT FROM source#>>'{request,family}'
      OR head.entity_id IS DISTINCT FROM source#>>'{request,entityId}' OR head.manifest_hash IS DISTINCT FROM source->>'manifestHash' THEN
      RAISE EXCEPTION 'page source is not current' USING ERRCODE='23514'; END IF;
    IF NEW.state='published' AND NEW.descriptor->>'mode'='embedded' THEN
      FOR unit_id IN SELECT jsonb_array_elements_text(source->'unitIds') LOOP
        IF NOT EXISTS(SELECT 1 FROM public.job_effect_units u JOIN public.job_effect_batches b
          ON b.tenant_id=u.tenant_id AND b.id=u.batch_id
          WHERE u.tenant_id=NEW.tenant_id AND u.id=unit_id AND u.head_id=head.id AND u.revision=head.revision
            AND u.source_hash=head.source_hash AND u.manifest_hash=head.manifest_hash AND b.state='received') THEN
          RAISE EXCEPTION 'page publication requires complete current units' USING ERRCODE='23514'; END IF;
      END LOOP;
    END IF;
  END LOOP;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.job_effect_batches_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE membership_text text;
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'batch receipts cannot be deleted' USING ERRCODE='23514'; END IF;
  -- Members are fixed hexadecimal strings, so compact array framing is unambiguous.
  IF NOT public.job_effect_batch_descriptor_valid(NEW.descriptor,NEW.unit_ids,NEW.count) THEN
    RAISE EXCEPTION 'invalid complete batch descriptor' USING ERRCODE='23514'; END IF;
  SELECT '['||string_agg(to_jsonb(value)::text,',' ORDER BY ordinality)||']' INTO membership_text
    FROM jsonb_array_elements_text(NEW.unit_ids) WITH ORDINALITY;
  IF encode(sha256(convert_to(membership_text,'UTF8')),'hex')<>NEW.membership_hash THEN
    RAISE EXCEPTION 'batch membership digest mismatch' USING ERRCODE='23514'; END IF;
  IF TG_OP='INSERT' THEN
    PERFORM public.job_effect_page_actor(NEW.tenant_id,NEW.reservation_job_id,NEW.reservation_generation,NULL,NULL);
    IF NEW.state<>'reserved' THEN RAISE EXCEPTION 'batch must begin reserved' USING ERRCODE='23514'; END IF;
  ELSE
    IF (to_jsonb(NEW)-ARRAY['reservation_job_id','reservation_generation','dispatch_job_id','dispatch_generation','state','result','abandonment_reason','updated_at'])
      IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['reservation_job_id','reservation_generation','dispatch_job_id','dispatch_generation','state','result','abandonment_reason','updated_at']) THEN
      RAISE EXCEPTION 'batch identity and membership are immutable' USING ERRCODE='23514'; END IF;
    IF current_setting('app.job_effect_retention',true)='v1' THEN
      -- Spec 206 retention: received -> pruned is the only update allowed under the label.
      IF OLD.state<>'received' OR NEW.state<>'pruned' OR NEW.result IS NOT NULL
        OR NEW.reservation_job_id<>OLD.reservation_job_id OR NEW.reservation_generation<>OLD.reservation_generation
        OR NEW.dispatch_job_id IS DISTINCT FROM OLD.dispatch_job_id OR NEW.dispatch_generation IS DISTINCT FROM OLD.dispatch_generation
        OR NEW.abandonment_reason IS NOT NULL
        OR NOT public.job_effect_retention_job_ended(OLD.tenant_id,OLD.dispatch_job_id)
        OR EXISTS (SELECT 1 FROM public.job_effect_units u JOIN public.job_effects h
          ON h.tenant_id=u.tenant_id AND h.id=u.head_id AND h.kind='head'
          WHERE u.tenant_id=OLD.tenant_id AND u.batch_id=OLD.id AND h.revision=u.revision) THEN
        RAISE EXCEPTION 'batch retention denied' USING ERRCODE='23514';
      END IF;
    ELSIF OLD.state='reserved' AND NEW.state='reserved' THEN
      PERFORM public.job_effect_page_actor(NEW.tenant_id,NEW.reservation_job_id,NEW.reservation_generation,OLD.reservation_job_id,OLD.reservation_generation);
    ELSIF OLD.state='reserved' AND NEW.state='abandoned_unsent' THEN
      PERFORM public.job_effect_page_actor(NEW.tenant_id,NULL,NULL,OLD.reservation_job_id,OLD.reservation_generation);
      IF NEW.reservation_job_id<>OLD.reservation_job_id OR NEW.reservation_generation<>OLD.reservation_generation THEN
        RAISE EXCEPTION 'abandoned owner is immutable' USING ERRCODE='23514'; END IF;
    ELSIF OLD.state='reserved' AND NEW.state='admitted' THEN
      PERFORM public.job_effect_page_actor(NEW.tenant_id,OLD.reservation_job_id,OLD.reservation_generation,NULL,NULL);
      IF NEW.reservation_job_id<>OLD.reservation_job_id OR NEW.reservation_generation<>OLD.reservation_generation
        OR NEW.dispatch_job_id IS DISTINCT FROM OLD.reservation_job_id OR NEW.dispatch_generation IS DISTINCT FROM OLD.reservation_generation THEN
        RAISE EXCEPTION 'dispatch must preserve current reservation owner' USING ERRCODE='23514'; END IF;
    ELSIF OLD.state='admitted' AND NEW.state='received' THEN
      -- Historical response retention deliberately does not inspect semantic heads.
      PERFORM public.job_effect_page_actor(NEW.tenant_id,OLD.dispatch_job_id,OLD.dispatch_generation,NULL,NULL);
      IF NEW.reservation_job_id<>OLD.reservation_job_id OR NEW.reservation_generation<>OLD.reservation_generation
        OR NEW.dispatch_job_id IS DISTINCT FROM OLD.dispatch_job_id OR NEW.dispatch_generation IS DISTINCT FROM OLD.dispatch_generation THEN
        RAISE EXCEPTION 'response ownership is immutable' USING ERRCODE='23514'; END IF;
    ELSE
      RAISE EXCEPTION 'batch transition or immutable receipt mutation denied' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- Widen the shape check by one state. NOT VALID skips re-checking every stored vector
-- (each row passed the stricter old check); it is still enforced on every write.
-- The swap takes ACCESS EXCLUSIVE briefly: give up fast rather than queue writers behind it.
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.job_effect_batches DROP CONSTRAINT job_effect_batches_shape;
ALTER TABLE public.job_effect_batches ADD CONSTRAINT job_effect_batches_shape CHECK((((state IN ('reserved','abandoned_unsent') AND dispatch_job_id IS NULL AND dispatch_generation IS NULL AND result IS NULL)
    OR (state IN ('admitted','received','pruned') AND length(dispatch_job_id) BETWEEN 1 AND 256 AND dispatch_generation>=0
      AND ((state='admitted' AND result IS NULL) OR (state='received' AND public.job_effect_vectors_valid(result,count))
        OR (state='pruned' AND result IS NULL))))
    AND ((state='abandoned_unsent' AND length(abandonment_reason) BETWEEN 1 AND 160) OR (state<>'abandoned_unsent' AND abandonment_reason IS NULL))) IS TRUE) NOT VALID;

REVOKE ALL ON FUNCTION public.job_effect_retention_job_ended(text,text) FROM PUBLIC;
DO $$ DECLARE api_role text; BEGIN
  FOREACH api_role IN ARRAY ARRAY['anon','authenticated','app_ledger'] LOOP
    IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=api_role) THEN
      EXECUTE format('REVOKE ALL ON FUNCTION public.job_effect_retention_job_ended(text,text) FROM %I',api_role);
    END IF;
  END LOOP;
END $$;
