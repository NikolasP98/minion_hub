-- Hub checks the caller's active org and Workspace availability. Only the
-- server's service-role writer may persist an eligible subscription.
REVOKE ALL ON TABLE public.identity_subscriptions FROM PUBLIC, anon, authenticated;
GRANT SELECT, DELETE ON TABLE public.identity_subscriptions TO authenticated;
DROP POLICY IF EXISTS idsub_self_insert ON public.identity_subscriptions;

CREATE OR REPLACE FUNCTION public.guard_shared_identity_subscription()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  identity_owner uuid;
  identity_provider text;
  identity_shareable boolean;
  member_count integer;
BEGIN
  -- Serialize admission with the identity update that unshares and clears it.
  SELECT i.user_id, i.provider, i.shareable
    INTO identity_owner, identity_provider, identity_shareable
    FROM public.user_identities AS i
    WHERE i.id = NEW.identity_id
    FOR SHARE;

  -- This release supports neither managed Google feed. This also fences stale
  -- Hub instances during the migration-first rollout.
  IF NOT FOUND OR NOT identity_shareable OR identity_owner = NEW.subscriber_profile_id
    OR identity_provider = 'google' THEN
    RAISE EXCEPTION 'identity is not available to subscribe' USING ERRCODE = '42501';
  END IF;

  PERFORM 1 FROM public.organization_members AS m
    WHERE m.organization_id = NEW.organization_id
      AND m.profile_id IN (identity_owner, NEW.subscriber_profile_id)
    ORDER BY m.profile_id
    FOR KEY SHARE;
  GET DIAGNOSTICS member_count = ROW_COUNT;
  IF member_count <> 2 THEN
    RAISE EXCEPTION 'identity is not available to subscribe' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER guard_shared_identity_subscription
  BEFORE INSERT OR UPDATE ON public.identity_subscriptions
  FOR EACH ROW EXECUTE FUNCTION public.guard_shared_identity_subscription();

REVOKE ALL ON FUNCTION public.guard_shared_identity_subscription()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.clear_unshared_identity_subscriptions()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  DELETE FROM public.identity_subscriptions WHERE identity_id = NEW.id;
  RETURN NEW;
END;
$$;

-- A failed cleanup aborts the update. Clear any legacy leftovers on re-share
-- as well, so a previous opt-in cannot regain admission.
CREATE TRIGGER clear_unshared_identity_subscriptions
  AFTER UPDATE OF shareable ON public.user_identities
  FOR EACH ROW WHEN (NOT NEW.shareable OR NOT OLD.shareable)
  EXECUTE FUNCTION public.clear_unshared_identity_subscriptions();

REVOKE ALL ON FUNCTION public.clear_unshared_identity_subscriptions()
  FROM PUBLIC, anon, authenticated, service_role;
