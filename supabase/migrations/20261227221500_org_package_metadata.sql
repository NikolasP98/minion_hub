-- Spec 212 P0a: non-authoritative metadata only; no organization backfill or activation.
-- First allocation only: never adopt a pre-existing role with unknown grants.
-- Successful replay is skipped by the canonical migration ledger, not by ACL reuse.
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname IN ('package_metadata_reader','package_metadata_writer')) THEN
    RAISE EXCEPTION 'package_metadata_role_conflict';
  END IF;
  CREATE ROLE package_metadata_reader NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS;
  CREATE ROLE package_metadata_writer NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS;
  -- PostgreSQL 17 creator ADMIN membership does not itself permit SET ROLE.
  -- Add only the trusted migration/host membership; do not inherit runtime grants.
  EXECUTE format('GRANT package_metadata_reader, package_metadata_writer TO %I WITH SET TRUE, INHERIT FALSE, ADMIN FALSE', current_user);
END $$;

CREATE FUNCTION public.package_metadata_contracts_valid(v jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog AS $$
BEGIN
  IF v IS NULL OR jsonb_typeof(v)<>'object' OR octet_length(v::text)>4096 THEN RETURN false; END IF;
  RETURN COALESCE((SELECT array_agg(k ORDER BY k COLLATE "C") FROM jsonb_object_keys(v) k)
    = ARRAY['eventCatalog','hostAbi','schemaReader','schemaWriter','sdk','server']
    AND NOT EXISTS (SELECT FROM jsonb_each(v) e WHERE jsonb_typeof(e.value)<>'string'
      OR octet_length(e.value #>> '{}') NOT BETWEEN 1 AND 256), false);
END $$;
REVOKE ALL ON FUNCTION public.package_metadata_contracts_valid(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.package_metadata_contracts_valid(jsonb)
  TO package_metadata_reader,package_metadata_writer;

CREATE TABLE public.org_package_graphs (
  org_id uuid PRIMARY KEY REFERENCES public.organizations(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  graph_revision bigint NOT NULL DEFAULT 0 CHECK(graph_revision BETWEEN 0 AND 9007199254740990),
  execution_generation bigint NOT NULL DEFAULT 0 CHECK(execution_generation BETWEEN 0 AND 9007199254740990),
  metadata_state text NOT NULL DEFAULT 'empty' CHECK(metadata_state IN ('empty','prepared')),
  catalog_set_ref text CHECK(octet_length(catalog_set_ref) BETWEEN 1 AND 256),
  host_contracts jsonb,
  prepared_receipt_id uuid,
  applied_receipt_id uuid CHECK(applied_receipt_id IS NULL),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  CHECK ((metadata_state='empty' AND graph_revision=0 AND execution_generation=0
    AND catalog_set_ref IS NULL AND host_contracts IS NULL AND prepared_receipt_id IS NULL)
    OR (metadata_state='prepared' AND graph_revision>0 AND execution_generation>0
      AND catalog_set_ref IS NOT NULL AND prepared_receipt_id IS NOT NULL
      AND public.package_metadata_contracts_valid(host_contracts)))
);
CREATE TABLE public.org_package_operations (
  org_id uuid NOT NULL REFERENCES public.org_package_graphs(org_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  action text NOT NULL CHECK(action='prepare'),
  operation_id uuid NOT NULL,
  receipt_id uuid NOT NULL,
  status text NOT NULL CHECK(status='accepted'),
  input_hash text NOT NULL CHECK(input_hash ~ '^[0-9a-f]{64}$'),
  input_binding jsonb NOT NULL CHECK(jsonb_typeof(input_binding)='object' AND octet_length(input_binding::text)<=1048576),
  actor_profile_id uuid NOT NULL,
  service_purpose text CHECK(service_purpose IS NULL),
  expected_revision bigint NOT NULL CHECK(expected_revision BETWEEN 0 AND 9007199254740990),
  expected_generation bigint NOT NULL CHECK(expected_generation BETWEEN 0 AND 9007199254740990),
  result_revision bigint NOT NULL CHECK(result_revision BETWEEN 0 AND 9007199254740990 AND result_revision=expected_revision+1),
  result_generation bigint NOT NULL CHECK(result_generation BETWEEN 0 AND 9007199254740990 AND result_generation=expected_generation+1),
  catalog_set_ref text NOT NULL CHECK(octet_length(catalog_set_ref) BETWEEN 1 AND 256),
  host_contracts jsonb NOT NULL CHECK(public.package_metadata_contracts_valid(host_contracts)),
  policy_evidence jsonb NOT NULL CHECK(jsonb_typeof(policy_evidence)='object' AND octet_length(policy_evidence::text)<=65536),
  snapshot jsonb NOT NULL CHECK(jsonb_typeof(snapshot)='object' AND octet_length(snapshot::text)<=1048576),
  receipt jsonb NOT NULL CHECK(jsonb_typeof(receipt)='object' AND octet_length(receipt::text)<=65536),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  accepted_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY(org_id,action,operation_id), UNIQUE(org_id,receipt_id)
);
ALTER TABLE public.org_package_graphs ADD CONSTRAINT package_prepared_receipt_fk
  FOREIGN KEY(org_id,prepared_receipt_id) REFERENCES public.org_package_operations(org_id,receipt_id)
  ON UPDATE RESTRICT ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE public.org_package_graphs ADD CONSTRAINT package_applied_receipt_fk
  FOREIGN KEY(org_id,applied_receipt_id) REFERENCES public.org_package_operations(org_id,receipt_id)
  ON UPDATE RESTRICT ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.org_package_graphs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.org_package_graphs FORCE ROW LEVEL SECURITY;
ALTER TABLE public.org_package_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.org_package_operations FORCE ROW LEVEL SECURITY;
CREATE POLICY package_graph_org ON public.org_package_graphs
  TO package_metadata_reader,package_metadata_writer
  USING(org_id::text=current_setting('app.current_org_id',true))
  WITH CHECK(org_id::text=current_setting('app.current_org_id',true));
CREATE POLICY package_operation_org ON public.org_package_operations
  TO package_metadata_reader,package_metadata_writer
  USING(org_id::text=current_setting('app.current_org_id',true))
  WITH CHECK(org_id::text=current_setting('app.current_org_id',true));
REVOKE ALL ON public.org_package_graphs,public.org_package_operations FROM PUBLIC,app_ledger,anon,authenticated;
GRANT USAGE ON SCHEMA public TO package_metadata_reader,package_metadata_writer;
GRANT SELECT ON public.org_package_graphs,public.org_package_operations TO package_metadata_reader;
GRANT SELECT,INSERT ON public.org_package_graphs,public.org_package_operations TO package_metadata_writer;
GRANT UPDATE ON public.org_package_graphs TO package_metadata_writer;

CREATE FUNCTION public.package_metadata_graph_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.graph_revision<>0 OR NEW.execution_generation<>0 OR NEW.metadata_state<>'empty'
      OR NEW.catalog_set_ref IS NOT NULL OR NEW.host_contracts IS NOT NULL
      OR NEW.prepared_receipt_id IS NOT NULL OR NEW.applied_receipt_id IS NOT NULL THEN
      RAISE EXCEPTION 'package_initial_state_invalid' USING ERRCODE='23514';
    END IF;
    NEW.created_at=transaction_timestamp();
  ELSE
    IF NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.created_at IS DISTINCT FROM OLD.created_at
      OR NEW.applied_receipt_id IS NOT NULL OR NEW.metadata_state<>'prepared'
      OR NEW.graph_revision<>OLD.graph_revision+1 OR NEW.execution_generation<>OLD.execution_generation+1
      OR NEW.prepared_receipt_id IS NOT DISTINCT FROM OLD.prepared_receipt_id THEN
      RAISE EXCEPTION 'package_transition_invalid' USING ERRCODE='23514';
    END IF;
  END IF;
  NEW.updated_at=transaction_timestamp(); RETURN NEW;
END $$;
CREATE TRIGGER package_graph_guard BEFORE INSERT OR UPDATE ON public.org_package_graphs
  FOR EACH ROW EXECUTE FUNCTION public.package_metadata_graph_guard();
CREATE FUNCTION public.package_metadata_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$ BEGIN
  RAISE EXCEPTION 'package_metadata_immutable' USING ERRCODE='42501';
END $$;
CREATE TRIGGER package_operation_immutable BEFORE UPDATE OR DELETE ON public.org_package_operations
  FOR EACH ROW EXECUTE FUNCTION public.package_metadata_immutable();
CREATE TRIGGER package_graph_no_delete BEFORE DELETE ON public.org_package_graphs
  FOR EACH ROW EXECUTE FUNCTION public.package_metadata_immutable();
CREATE TRIGGER package_operation_no_truncate BEFORE TRUNCATE ON public.org_package_operations
  EXECUTE FUNCTION public.package_metadata_immutable();
CREATE TRIGGER package_graph_no_truncate BEFORE TRUNCATE ON public.org_package_graphs
  EXECUTE FUNCTION public.package_metadata_immutable();
CREATE FUNCTION public.package_metadata_operation_stamp() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$ BEGIN
  NEW.created_at=transaction_timestamp(); NEW.accepted_at=transaction_timestamp(); RETURN NEW;
END $$;
CREATE TRIGGER package_operation_stamp BEFORE INSERT ON public.org_package_operations
  FOR EACH ROW EXECUTE FUNCTION public.package_metadata_operation_stamp();

-- Deferred checks see the final first-header state, not its transient empty insertion.
CREATE FUNCTION public.package_metadata_commit_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE g public.org_package_graphs; o public.org_package_operations;
BEGIN
  IF TG_TABLE_NAME='org_package_operations' THEN
    SELECT * INTO g FROM public.org_package_graphs WHERE org_id=NEW.org_id;
    IF NOT FOUND OR g.prepared_receipt_id IS DISTINCT FROM NEW.receipt_id
      OR g.graph_revision<>NEW.result_revision OR g.execution_generation<>NEW.result_generation THEN
      RAISE EXCEPTION 'package_receipt_unlinked' USING ERRCODE='23514';
    END IF;
    RETURN NULL;
  END IF;
  IF TG_OP='INSERT' THEN
    SELECT * INTO g FROM public.org_package_graphs WHERE org_id=NEW.org_id;
  ELSE g=NEW; END IF;
  IF g.metadata_state<>'prepared' THEN
    RAISE EXCEPTION 'package_bootstrap_incomplete' USING ERRCODE='23514';
  END IF;
  SELECT * INTO o FROM public.org_package_operations WHERE org_id=g.org_id AND receipt_id=g.prepared_receipt_id;
  IF NOT FOUND OR o.action<>'prepare' OR o.status<>'accepted' OR o.result_revision<>g.graph_revision
    OR o.result_generation<>g.execution_generation OR o.catalog_set_ref IS DISTINCT FROM g.catalog_set_ref
    OR o.host_contracts IS DISTINCT FROM g.host_contracts THEN
    RAISE EXCEPTION 'package_receipt_mismatch' USING ERRCODE='23514';
  END IF;
  IF (TG_OP='INSERT' AND (o.expected_revision<>0 OR o.expected_generation<>0))
    OR (TG_OP='UPDATE' AND (o.expected_revision<>OLD.graph_revision OR o.expected_generation<>OLD.execution_generation)) THEN
    RAISE EXCEPTION 'package_receipt_cas_invalid' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER package_graph_commit AFTER INSERT OR UPDATE ON public.org_package_graphs
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.package_metadata_commit_guard();
CREATE CONSTRAINT TRIGGER package_operation_commit AFTER INSERT ON public.org_package_operations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.package_metadata_commit_guard();
REVOKE ALL ON FUNCTION public.package_metadata_graph_guard(),public.package_metadata_immutable(),
  public.package_metadata_operation_stamp(),public.package_metadata_commit_guard() FROM PUBLIC;
