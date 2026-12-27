-- Run only in a disposable local PostgreSQL database, after loading
-- seed/shared-identity-admission.sql and applying the admission migration.
-- Abort on the first failed assertion and leave the fixture unchanged.
\set ON_ERROR_STOP on
BEGIN;

-- A normal signed-in API principal retains its own read and revoke powers.
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claim.sub = '00000000-0000-4000-8000-000000001371';
DO $$
BEGIN
  IF (SELECT count(*) FROM public.identity_subscriptions) <> 2 THEN
    RAISE EXCEPTION 'self-read did not isolate the subscriber';
  END IF;
  DELETE FROM public.identity_subscriptions
    WHERE subscriber_profile_id = '00000000-0000-4000-8000-000000001373';
  IF FOUND THEN RAISE EXCEPTION 'foreign subscriber revoke was permitted'; END IF;
  DELETE FROM public.identity_subscriptions
    WHERE identity_id = '00000000-0000-4000-8000-000000001391';
  IF NOT FOUND THEN RAISE EXCEPTION 'paused self-revoke was denied'; END IF;

  BEGIN
    INSERT INTO public.identity_subscriptions (identity_id, subscriber_profile_id, organization_id)
    VALUES ('00000000-0000-4000-8000-000000001392', '00000000-0000-4000-8000-000000001371',
      '00000000-0000-4000-8000-000000001381');
    RAISE EXCEPTION 'authenticated raw admission was permitted';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  IF has_table_privilege(current_user, 'public.identity_subscriptions', 'UPDATE, TRUNCATE') THEN
    RAISE EXCEPTION 'authenticated mutation grants remain';
  END IF;
END $$;
RESET ROLE;
SELECT 'PASS authenticated raw admission denial, self-revoke and cross-subscriber isolation';

SET LOCAL ROLE service_role;
DO $$
DECLARE
  subscriber constant uuid := '00000000-0000-4000-8000-000000001371';
  foreign_subscriber constant uuid := '00000000-0000-4000-8000-000000001373';
  org constant uuid := '00000000-0000-4000-8000-000000001381';
  foreign_org constant uuid := '00000000-0000-4000-8000-000000001382';
  google_mailbox constant uuid := '00000000-0000-4000-8000-000000001391';
  outlook_mailbox constant uuid := '00000000-0000-4000-8000-000000001392';
  unshared_mailbox constant uuid := '00000000-0000-4000-8000-000000001393';
  scenario record;
BEGIN
  FOR scenario IN SELECT * FROM (VALUES
    (google_mailbox, subscriber, org),
    (outlook_mailbox, foreign_subscriber, org),
    (outlook_mailbox, foreign_subscriber, foreign_org),
    (unshared_mailbox, subscriber, org)
  ) AS denied(identity_id, subscriber_id, organization_id)
  LOOP
    BEGIN
      INSERT INTO public.identity_subscriptions (identity_id, subscriber_profile_id, organization_id)
      VALUES (scenario.identity_id, scenario.subscriber_id, scenario.organization_id);
      RAISE EXCEPTION 'ineligible server admission was permitted';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;

  -- The current and incumbent Hub writer use this same upsert.
  INSERT INTO public.identity_subscriptions (identity_id, subscriber_profile_id, organization_id)
  VALUES (outlook_mailbox, subscriber, org)
  ON CONFLICT (identity_id, subscriber_profile_id)
  DO UPDATE SET organization_id = EXCLUDED.organization_id;

  BEGIN
    UPDATE public.identity_subscriptions SET organization_id = foreign_org
    WHERE identity_id = outlook_mailbox AND subscriber_profile_id = subscriber;
    RAISE EXCEPTION 'cross-org reassignment was permitted';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  IF NOT EXISTS (SELECT 1 FROM public.identity_subscriptions
      WHERE identity_id = outlook_mailbox AND subscriber_profile_id = subscriber
        AND organization_id = org) THEN
    RAISE EXCEPTION 'authorized non-Google admission did not persist';
  END IF;
END $$;
RESET ROLE;
SELECT 'PASS service admission, Workspace pause, shareability, and both membership checks';

CREATE FUNCTION pg_temp.inject_shared_cleanup_failure()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'synthetic shared cleanup failure' USING ERRCODE = 'P0002';
END $$;

CREATE TRIGGER fixture_shared_cleanup_failure
  BEFORE DELETE ON public.identity_subscriptions
  FOR EACH ROW EXECUTE FUNCTION pg_temp.inject_shared_cleanup_failure();

SET LOCAL ROLE service_role;
DO $$
DECLARE
  mailbox constant uuid := '00000000-0000-4000-8000-000000001392';
BEGIN
  BEGIN
    UPDATE public.user_identities SET shareable = false WHERE id = mailbox;
    RAISE EXCEPTION 'unshare hid a cleanup failure';
  EXCEPTION WHEN SQLSTATE 'P0002' THEN NULL;
  END;
  IF NOT EXISTS (SELECT 1 FROM public.user_identities WHERE id = mailbox AND shareable)
    OR NOT EXISTS (SELECT 1 FROM public.identity_subscriptions WHERE identity_id = mailbox) THEN
    RAISE EXCEPTION 'failed cleanup did not roll back the share edit';
  END IF;
END $$;
RESET ROLE;
DROP TRIGGER fixture_shared_cleanup_failure ON public.identity_subscriptions;
SELECT 'PASS failed unshare surfaces the database error and rolls back';

SET LOCAL ROLE service_role;
DO $$
DECLARE
  mailbox constant uuid := '00000000-0000-4000-8000-000000001392';
  legacy constant uuid := '00000000-0000-4000-8000-000000001393';
  google_mailbox constant uuid := '00000000-0000-4000-8000-000000001391';
BEGIN
  UPDATE public.user_identities SET shareable = false WHERE id = mailbox;
  IF EXISTS (SELECT 1 FROM public.identity_subscriptions WHERE identity_id = mailbox) THEN
    RAISE EXCEPTION 'unshare retry retained an old opt-in';
  END IF;
  UPDATE public.user_identities SET shareable = true WHERE id IN (mailbox, legacy);
  IF EXISTS (SELECT 1 FROM public.identity_subscriptions WHERE identity_id IN (mailbox, legacy)) THEN
    RAISE EXCEPTION 'reshare restored a previous opt-in';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.identity_subscriptions WHERE identity_id = google_mailbox) THEN
    RAISE EXCEPTION 'unrelated historical subscription was changed';
  END IF;
  IF (SELECT count(*) FROM public.user_identities
      WHERE (id, secret_ciphertext, secret_iv) IN (
        (mailbox, 'fixture-outlook', 'fixture-iv'),
        (legacy, 'fixture-legacy', 'fixture-iv'),
        (google_mailbox, 'fixture-ciphertext', 'fixture-iv')
      )) <> 3 THEN
    RAISE EXCEPTION 'shared inbox operations changed fixture grant bytes';
  END IF;
END $$;
RESET ROLE;
SELECT 'PASS authorized unshare retry, reshare hygiene and grant retention';

ROLLBACK;
